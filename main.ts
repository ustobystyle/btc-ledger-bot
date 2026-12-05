// BTC Ledger 參賽機器人：平常抱著 BTC 不動，只在極少數的強趨勢出現時才進場。
//
// 傳輸格式（agent-fun/btc-ledger/v1）：stdin 每行一個 JSON K 線，
// 價格以 BTC 計價，每 15 分鐘一個步進，三種資產依 ETH、SOL、RAY 的順序出現；
// stdout 每行回一個 JSON 決策：{"action":"hold"}，或是
// {"action":"buy"|"sell","pct":N}，N 為總持有部位的整數百分比（20～100）。
// 讀到 stdin 結束就離開。完全確定性：沒有隨機、沒有時鐘、沒有網路、沒有讀檔。
//
// 策略一句話（完整說明見 README.md）：
//   預設持有 BTC。某種資產的趨勢 z 值夠大（四小時漲幅是近期波動的三倍以上），
//   且價格站在慢速均線之上時，才滿倉買進一種資產；趨勢反轉、從進場後高點回落 2%、
//   或總淨值從高點回落 2% 時就出場，觸發淨值守衛後本窗口不再交易。
//   接近窗口尾聲仍未成交過任何一筆時，改買波動最小的資產 20%，
//   用最低成本滿足「至少一筆交易」的參賽門檻。
//
// 帳本鏡像：機器人用 BigInt 整數運算，照重播規則一模一樣地維護自己的帳本
// （BTC 餘額、持倉、待成交委託），所以永遠知道自己持有什麼、下一筆委託會花多少。

// -------------------------------------------------------------------------------------------------
// 參數。數值是在 2026-10-01 之前的 Binance 衍生窗口上挑的，再用 10 月之後的保留窗口
// 以及套件的練習窗口驗證過（見 README.md「驗證」一段）。
// -------------------------------------------------------------------------------------------------
export interface Params {
  /** 量測趨勢用的 K 線根數（16 根＝4 小時）。 */
  lookback: number;
  /** 波動估計的指數加權半衰期（單位：根 K 線）。 */
  volHalfLife: number;
  /** 慢速均線的跨度（單位：根 K 線）；進場要求價格在它之上。 */
  slowEma: number;
  /** 趨勢 z 值達到多少才進場。 */
  zEnter: number;
  /** 持有的資產趨勢 z 值跌破多少就出場。 */
  zExit: number;
  /** 從進場後最高收盤價回落多少就出場（0.02＝2%）。 */
  trailStop: number;
  /** 總淨值從高點回落多少就全數出場並停手。 */
  guardDd: number;
  /** 守衛觸發後停手幾根 K 線（1000 根等於本窗口剩下的全部時間）。 */
  guardCooldown: number;
  /** 出場後，隔幾根 K 線才允許重新買進同一種資產。 */
  reentryCooldown: number;
  /** 同時最多持有幾種資產；每種部位是總持有部位的 100 / maxPositions%。 */
  maxPositions: number;
  /** 開始交易前需要累積幾根 K 線的歷史。 */
  warmup: number;
  /** 窗口最後幾步不再開新倉（尾盤進場賺不到錢，只付手續費）。 */
  noEntryTail: number;
}

export const DEFAULT_PARAMS: Params = {
  lookback: 16,
  volHalfLife: 32,
  slowEma: 48,
  zEnter: 3.0,
  zExit: -1.0,
  trailStop: 0.02,
  guardDd: 0.02,
  guardCooldown: 1000,
  reentryCooldown: 8,
  maxPositions: 1,
  warmup: 24,
  noEntryTail: 16,
};

// -------------------------------------------------------------------------------------------------
// 規則書上的固定數字（不是參數，不能調）。
// -------------------------------------------------------------------------------------------------
const PICO = 1_000_000_000_000n; // 1 BTC＝10^12 pBTC；同時也是 10^-12 單位的 1 單位
const FEE_NUM = 9970n; // 手續費 0.3%：金額乘上 9970 / 10000
const FEE_DEN = 10000n;
const STEP_MS = 900_000; // 15 分鐘
const STEPS_PER_WINDOW = 288; // 練習窗口與決賽窗口都是 288 步
const TRADE_ORDER = ['ETH', 'SOL', 'RAY'];
// 距離窗口結束幾步時，若還沒成交過任何一筆，就開始嘗試保底交易。
// （窗口每種資產最多缺 5 根 K 線仍可評分，留 8 步當緩衝。）
const RESCUE_LEAD = 8;
// 已知的窗口結束時間（最後一步的收盤時刻）。只用在窗口第一步剛好缺失時定位
// 「最後一步」；否則結束時間就是第一步加 287 步。數字來自規則書，不是資料。
const KNOWN_ENDS = [
  Date.parse('2026-12-04T00:00:00Z'), // 練習窗口
  Date.parse('2026-12-14T12:00:00Z'), // 決賽窗口
];

const HOLD_TEXT = '{"action":"hold"}';
const buyText = (pct: number): string => `{"action":"buy","pct":${pct}}`;
const sellText = (pct: number): string => `{"action":"sell","pct":${pct}}`;

// -------------------------------------------------------------------------------------------------
// 單一資產的趨勢指標（浮點數只用來做決策，不碰錢）。
// -------------------------------------------------------------------------------------------------
class TrendTracker {
  private history: number[] = []; // 對數收盤價，只保留趨勢量測需要的長度
  private count = 0; // 看過幾根收盤價
  private variance = 0; // 15 分鐘對數報酬平方的指數加權平均
  private slowAvg = 0; // 對數收盤價的慢速均線
  private prevLog = 0;

  private readonly p: Params;

  constructor(p: Params) {
    this.p = p;
  }

  /** 餵進一根收盤價（pBTC 整數），更新波動、均線與歷史。 */
  observe(close: bigint): void {
    const x = Math.log(Number(close));
    if (this.count === 0) {
      this.slowAvg = x;
    } else {
      const ret = x - this.prevLog;
      const alpha = 1 - Math.pow(0.5, 1 / this.p.volHalfLife);
      // 用第一筆報酬當作波動的起點，避免早期 z 值被接近 0 的分母吹大。
      this.variance = this.count === 1 ? ret * ret : (1 - alpha) * this.variance + alpha * ret * ret;
      const beta = 2 / (this.p.slowEma + 1);
      this.slowAvg = (1 - beta) * this.slowAvg + beta * x;
    }
    this.prevLog = x;
    this.count += 1;
    this.history.push(x);
    if (this.history.length > this.p.lookback + 1) this.history.shift();
  }

  /** 趨勢 z 值：lookback 根內的對數漲幅，除以（每根波動 × √lookback）。歷史不足時為 0。 */
  zScore(): number {
    if (this.history.length <= this.p.lookback || this.variance <= 0) return 0;
    const move = this.history[this.history.length - 1] - this.history[0];
    return move / (Math.sqrt(this.variance) * Math.sqrt(this.p.lookback));
  }

  /** 目前價格是否在慢速均線之上。 */
  aboveSlow(): boolean {
    return this.prevLog > this.slowAvg;
  }

  /** 最近的波動估計（保底交易挑最平靜的資產用）。還沒資料時視為無限大。 */
  get vol(): number {
    return this.count === 0 ? Infinity : this.variance;
  }
}

// -------------------------------------------------------------------------------------------------
// 帳本鏡像：重播端帳本的精確複本，全部用 BigInt 整數運算。
// -------------------------------------------------------------------------------------------------
interface Outstanding {
  asset: string;
  kind: 'buy' | 'sell';
  spend: bigint; // 買單：要花的 pBTC
  qty: bigint; // 賣單：要賣的數量（成交時以實際持倉為上限）
}

class Books {
  cash = PICO; // BTC 餘額（pBTC）
  lots = new Map<string, bigint>(); // 資產 -> 持有數量（10^-12 單位）
  latest = new Map<string, bigint>(); // 資產 -> 最新收盤價
  decided: Outstanding[] = []; // 本步已決定的委託，下一步才成交
  decidedAt = -1;
  due: Outstanding[] = []; // 上一步決定的委託，本步等著成交
  fills = 0; // 自己成交過的筆數

  private worth(qty: bigint, price: bigint): bigint {
    return (qty * price) / PICO;
  }

  /** 總淨值 E：以最新收盤價計價（不扣手續費），與重播端回答每行時的算法一致。 */
  total(): bigint {
    let sum = this.cash;
    for (const [asset, qty] of this.lots) {
      if (qty > 0n) sum += this.worth(qty, this.latest.get(asset)!);
    }
    // 本步要成交的買單、但該資產的 K 線還沒送到：重播端在第一行之前就已經
    // 把花費轉成部位了；這裡先用前一根收盤價估算（K 線一到就精確）。
    for (const o of this.due) {
      if (o.kind === 'buy') sum -= o.spend - (o.spend * FEE_NUM) / FEE_DEN;
    }
    return sum;
  }

  /** 還沒被買單預訂走的 BTC。 */
  spare(): bigint {
    let free = this.cash;
    for (const o of this.decided) if (o.kind === 'buy') free -= o.spend;
    for (const o of this.due) if (o.kind === 'buy') free -= o.spend; // 還沒扣帳，但一定會扣
    return free;
  }

  /** 新的一步開始時呼叫：上一步的委託變成待成交（步進不連續時則作廢）。 */
  beginStep(t: number): void {
    // 還卡在 due 裡的委託，代表它的資產上一歩根本沒有 K 線：被拒絕，什麼都不變。
    this.due = [];
    if (this.decided.length > 0 && t === this.decidedAt + STEP_MS) this.due = this.decided;
    this.decided = [];
  }

  /** 每行 K 線先跑這一步：該資產待成交的委託以這根 K 線的開盤價成交。 */
  settle(asset: string, open: bigint): void {
    const mine = this.due.filter((o) => o.asset === asset);
    if (mine.length === 0) return;
    this.due = this.due.filter((o) => o.asset !== asset);
    for (const o of mine) {
      if (o.kind === 'buy') {
        const qty = (((o.spend * FEE_NUM) / FEE_DEN) * PICO) / open;
        if (qty === 0n || o.spend > this.cash) continue; // 成交時被拒
        this.cash -= o.spend;
        this.lots.set(asset, (this.lots.get(asset) ?? 0n) + qty);
      } else {
        const held = this.lots.get(asset) ?? 0n;
        if (held === 0n) continue;
        const qty = o.qty >= held ? held : o.qty;
        this.cash += (this.worth(qty, open) * FEE_NUM) / FEE_DEN;
        this.lots.set(asset, held - qty);
      }
      this.fills += 1;
    }
  }

  holding(asset: string): boolean {
    return (this.lots.get(asset) ?? 0n) > 0n;
  }

  /** 這種資產現在有委託在跑（已決定或等成交）嗎？同一時間一種資產只下一張單。 */
  occupied(asset: string): boolean {
    return (
      this.decided.some((o) => o.asset === asset) || this.due.some((o) => o.asset === asset)
    );
  }

  /** 下一張買單：花總淨值的 pct%。花費超過可用餘額時不下單（重播端也會拒絕）。 */
  buy(asset: string, pct: number, t: number): boolean {
    const spend = (this.total() * BigInt(pct)) / 100n;
    if (spend > this.spare()) return false;
    this.decided.push({ asset, kind: 'buy', spend, qty: 0n });
    this.decidedAt = t;
    return true;
  }

  /** 下一張賣單：賣掉全部持倉。金額寫成總淨值的 100%，重播端會自動以持倉為上限。 */
  sellAll(asset: string, t: number): void {
    const close = this.latest.get(asset)!;
    const qty = ((this.total() * 100n) / 100n) * PICO / close;
    this.decided.push({ asset, kind: 'sell', spend: 0n, qty });
    this.decidedAt = t;
  }
}

// -------------------------------------------------------------------------------------------------
// 交易機器人：每行 K 線給一個決策。
// -------------------------------------------------------------------------------------------------
export class Trader {
  private readonly trackers = new Map<string, TrendTracker>();
  readonly books = new Books();
  private currentT = -1;
  private firstT = -1;
  private finalT = -1; // 窗口最後一步的收盤時刻
  private peak = PICO; // 總淨值在步進收盤時的歷史高點（守衛用）
  private guardUntil = -1; // 守衛生效到的步進編號
  private entryPeak = new Map<string, number>(); // 資產 -> 進場後的最高對數收盤價
  private exitStep = new Map<string, number>(); // 資產 -> 上次出場決策的步進編號

  private readonly p: Params;
  private readonly lastStepOverride?: number;

  constructor(p: Params = DEFAULT_PARAMS, lastStepOverride?: number) {
    this.p = p;
    this.lastStepOverride = lastStepOverride;
  }

  private stepOf(t: number): number {
    return Math.round((t - this.firstT) / STEP_MS);
  }

  /** 由窗口第一步推算窗口結束時間；第一步若缺失，改用規則書上的已知結束時間。 */
  private findEnd(t0: number): number {
    for (const end of KNOWN_ENDS) {
      const start = end - (STEPS_PER_WINDOW - 1) * STEP_MS;
      if (t0 >= start && t0 <= end) return end;
    }
    return t0 + (STEPS_PER_WINDOW - 1) * STEP_MS;
  }

  /** 一步結束時呼叫：上一歩的收盤價都到齊了，現在的淨值就是重播端的步進淨值。 */
  private closeStep(): void {
    const e = this.books.total();
    if (e > this.peak) this.peak = e;
  }

  /** 持有中或已有買單在跑的資產數。 */
  private committedCount(): number {
    return TRADE_ORDER.filter(
      (a) =>
        this.books.holding(a) ||
        this.books.decided.some((o) => o.asset === a && o.kind === 'buy') ||
        this.books.due.some((o) => o.asset === a && o.kind === 'buy'),
    ).length;
  }

  /** 目前波動最小的資產（保底交易用）。 */
  private quietest(): string {
    let best = TRADE_ORDER[0];
    let bestVol = Infinity;
    for (const a of TRADE_ORDER) {
      const v = this.trackers.get(a)?.vol ?? Infinity;
      if (v < bestVol) {
        bestVol = v;
        best = a;
      }
    }
    return best;
  }

  /** 有幾種「沒持有、沒委託在跑、趨勢比這一種更強、且也達到進場門檻」的資產。 */
  private strongerRivals(asset: string, z: number): number {
    let n = 0;
    for (const a of TRADE_ORDER) {
      if (a === asset || this.books.holding(a) || this.books.occupied(a)) continue;
      const tr = this.trackers.get(a);
      const rz = tr?.zScore() ?? 0;
      if (rz > z && rz >= this.p.zEnter && (tr?.aboveSlow() ?? false)) n += 1;
    }
    return n;
  }

  private trackerFor(asset: string): TrendTracker {
    let tr = this.trackers.get(asset);
    if (!tr) {
      tr = new TrendTracker(this.p);
      this.trackers.set(asset, tr);
    }
    return tr;
  }

  /** 對一行 K 線做決策。輸入已驗證過的整數開盤價與收盤價。 */
  answer(candle: { asset: string; t: number; open: bigint; close: bigint }): string {
    const { asset, t, open, close } = candle;
    if (t !== this.currentT) {
      if (this.currentT !== -1) this.closeStep();
      if (this.firstT === -1) {
        this.firstT = t;
        this.finalT = this.lastStepOverride ?? this.findEnd(t);
      }
      this.currentT = t;
      this.books.beginStep(t);
    }
    this.books.settle(asset, open);
    this.books.latest.set(asset, close);
    const tr = this.trackerFor(asset);
    tr.observe(close);

    const step = this.stepOf(t);
    const left = Math.round((this.finalT - t) / STEP_MS); // 最後一步時為 0
    if (left <= 0) return HOLD_TEXT; // 最後一步下的單永遠不會成交
    if (this.books.occupied(asset)) return HOLD_TEXT; // 一種資產一次只跑一張單

    const total = this.books.total();

    // --- 淨值回撤守衛（每行都檢查；用重播端此刻看到的淨值）。---
    const dd = Number(((this.peak - total) * 1_000_000n) / this.peak) / 1e6;
    if (dd >= this.p.guardDd && this.guardUntil < step) this.guardUntil = step + this.p.guardCooldown;
    const guarded = step <= this.guardUntil;

    const z = tr.zScore();

    // --- 出場：守衛生效、追蹤停損、或趨勢明確反轉，任一成立就全數賣出。---
    if (this.books.holding(asset)) {
      const x = Math.log(Number(close));
      const best = Math.max(this.entryPeak.get(asset) ?? x, x);
      this.entryPeak.set(asset, best);
      const stopped = x < best + Math.log(1 - this.p.trailStop);
      if (guarded || stopped || z < this.p.zExit) {
        this.books.sellAll(asset, t);
        this.exitStep.set(asset, step);
        this.entryPeak.delete(asset);
        return sellText(100);
      }
      return HOLD_TEXT;
    }

    // --- 保底交易：參賽要求至少成交一筆。窗口尾聲仍未成交時，買波動最小的資產 20%。
    // 8 步前就開始嘗試，萬一委託因缺 K 線作廢，條件仍成立、會再試；最後兩步不限資產。
    const nothingDone = this.books.fills === 0 && this.committedCount() === 0;
    if (nothingDone && left <= RESCUE_LEAD && (asset === this.quietest() || left <= 2)) {
      if (this.books.buy(asset, 20, t)) return buyText(20);
    }

    // --- 進場：全部條件都要成立。---
    if (guarded || step < this.p.warmup || left <= this.p.noEntryTail) return HOLD_TEXT;
    const lastOut = this.exitStep.get(asset);
    if (lastOut !== undefined && step - lastOut < this.p.reentryCooldown) return HOLD_TEXT;
    if (!(z >= this.p.zEnter && tr.aboveSlow())) return HOLD_TEXT;
    const committed = this.committedCount();
    if (committed >= this.p.maxPositions) return HOLD_TEXT;
    // 強者優先：若有另一種未持有的資產趨勢更強、名額又不夠，就等它先上。
    if (committed + this.strongerRivals(asset, z) >= this.p.maxPositions) return HOLD_TEXT;
    const slot = Math.floor(100 / this.p.maxPositions);
    // 下單量：一個名額的份，或扣掉 0.5% 四捨五入餘裕後的可用餘額，取較小者；不到 20% 不下單。
    const freePct = Number((this.books.spare() * 1000n) / total) / 10 - 0.5;
    const pct = Math.min(slot, Math.floor(freePct));
    if (pct < 20) return HOLD_TEXT;
    if (!this.books.buy(asset, pct, t)) return HOLD_TEXT;
    this.entryPeak.set(asset, Math.log(Number(close)));
    return buyText(pct);
  }

  /** 回答一行原始輸入，回一行原始輸出（不含換行）。絕不拋出例外。 */
  onLine(line: string): string {
    try {
      const j = JSON.parse(line);
      if (!j || typeof j.asset !== 'string' || !Number.isSafeInteger(j.t)) return HOLD_TEXT;
      if (!/^[0-9]{1,20}$/.test(j.open) || !/^[0-9]{1,20}$/.test(j.close)) return HOLD_TEXT;
      const open = BigInt(j.open);
      const close = BigInt(j.close);
      if (open === 0n || close === 0n) return HOLD_TEXT;
      return this.answer({ asset: j.asset, t: j.t, open, close });
    } catch {
      return HOLD_TEXT;
    }
  }
}

/**
 * 建立一隻交易機器人。`lastStepOverride` 只供研究用：告訴機器人子窗口
 *（例如半個練習窗口）最後一步的收盤時刻，讓子窗口可以當成獨立窗口交易。
 * 實際參賽入口永遠不傳它。
 */
export function createTrader(p: Params = DEFAULT_PARAMS, lastStepOverride?: number): Trader {
  return new Trader(p, lastStepOverride);
}

// -------------------------------------------------------------------------------------------------
// stdin/stdout 迴圈。行只以 "\n" 切分；每行都先回答再讀下一行。
// 只有這個檔案是入口時才跑（研究腳本 import 時不跑）。
// -------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  const trader = createTrader();
  let rest = '';
  process.stdin.setEncoding('utf8'); // 跨 chunk 切開的多位元組字元也能正確解碼
  for await (const chunk of process.stdin) {
    rest += chunk;
    let nl: number;
    while ((nl = rest.indexOf('\n')) !== -1) {
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      process.stdout.write(trader.onLine(line) + '\n');
    }
  }
  if (rest.length > 0) process.stdout.write(trader.onLine(rest) + '\n');
}

const entry = process.argv[1] ?? '';
if (/main\.ts$/.test(entry.replace(/\\/g, '/'))) {
  // 不呼叫 process.exit()：stdin 結束、stdout 排空後行程自己離開，不會切斷任何回答。
  void main();
}
