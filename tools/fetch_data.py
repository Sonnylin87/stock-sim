"""下載股價資料 → data/*.json

用法：  python tools/fetch_data.py
需要：  pip install yfinance pandas

來源
- 收盤價：Yahoo Finance（yfinance），已做分割調整、未做配息調整。
- 現金股利：證交所「除權除息計算結果表」(TWT49U)，官方數字；快取在 tools/cache/。
  Yahoo 的台股配息常常缺漏，所以以證交所為主。

清理
- 只用 2010 年以後（Yahoo 更早的台股資料雜訊很多，證交所 API 也只到 2010）。
- 幾天內就彈回原價的假跳動 → 刪掉那幾天。
- 超過漲跌停又沒彈回的跳空（配股、減資、分割…）→ 把之前的價格等比例調整，讓那天報酬 = 0。
"""
import json, time, subprocess, datetime as dt
from pathlib import Path
import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data"
CACHE = Path(__file__).resolve().parent / "cache"
OUT.mkdir(exist_ok=True)
CACHE.mkdir(exist_ok=True)

LIST = [  # (代號, 名稱, 類型)  etf 證交稅 0.1%、stock 0.3%
    ("0050", "元大台灣50", "etf"), ("0056", "元大高股息", "etf"),
    ("2330", "台積電", "stock"), ("2317", "鴻海", "stock"), ("2454", "聯發科", "stock"),
    ("2382", "廣達", "stock"), ("2308", "台達電", "stock"), ("2881", "富邦金", "stock"),
    ("2882", "國泰金", "stock"), ("2412", "中華電", "stock"), ("2303", "聯電", "stock"),
    ("3711", "日月光投控", "stock"), ("2891", "中信金", "stock"), ("2886", "兆豐金", "stock"),
    ("1216", "統一", "stock"), ("1301", "台塑", "stock"), ("1303", "南亞", "stock"),
    ("2002", "中鋼", "stock"), ("2603", "長榮", "stock"), ("2357", "華碩", "stock"),
    ("3008", "大立光", "stock"), ("3231", "緯創", "stock"), ("2345", "智邦", "stock"),
    ("3017", "奇鋐", "stock"), ("2884", "玉山金", "stock"), ("2885", "元大金", "stock"),
    ("1101", "台泥", "stock"),
]
CODES = {c for c, _, _ in LIST}
EPOCH = dt.date(2000, 1, 1)
START = dt.date(2010, 1, 1)
TODAY = dt.date.today()



def roc(s):  # '100年10月26日' -> date
    y, rest = s.split("年")
    m, rest = rest.split("月")
    return dt.date(int(y) + 1911, int(m), int(rest.rstrip("日")))


def twse_exdiv():
    """{code: [(date, 權/息, 除權息前收盤價, 權值+息值)]}"""
    out = {}
    for y in range(START.year, TODAY.year + 1):
        f = CACHE / f"twt49u_{y}.json"
        if not f.exists() or y >= TODAY.year - 1:  # 今年和去年的每次重抓（跨年時去年底的除息才補得到）
            url = (f"https://www.twse.com.tw/rwd/zh/exRight/TWT49U?startDate={y}0101"
                   f"&endDate={min(dt.date(y, 12, 31), TODAY):%Y%m%d}&response=json")
            tmp = f.with_suffix(".tmp")
            # 用 curl：Python 3.13 的嚴格憑證檢查會拒絕證交所的憑證（Missing Subject Key Identifier）
            r = subprocess.run(["curl", "-s", "--max-time", "30", "-A", "Mozilla/5.0", "-o", str(tmp), url])
            time.sleep(3)  # 證交所會擋太快的請求
            try:
                ok = r.returncode == 0 and json.loads(tmp.read_text(encoding="utf-8")).get("stat") == "OK"
            except Exception:
                ok = False
            if ok:
                tmp.replace(f)
            else:
                tmp.unlink(missing_ok=True)
                if not f.exists():
                    raise SystemExit(f"證交所 {y} 年除權息資料抓不到，也沒有快取")
                print(f"  ⚠️ 證交所 {y} 年抓不到（可能擋國外 IP），沿用上次的快取")
        o = json.loads(f.read_text(encoding="utf-8"))
        assert o.get("stat") == "OK", (y, o.get("stat"))
        for r in o["data"]:
            if r[1] in CODES:
                out.setdefault(r[1], []).append((roc(r[0]), r[6], float(r[3].replace(",", "")),
                                                 float(r[5].replace(",", ""))))
    return out


def rnd(x):
    return float(f"{x:.4g}") if x < 1000 else round(x, 1)


def clean(days, close, divs, code):
    """刪假跳動、把持續性跳空當公司行動調整。divs: {day: cash}，會跟著價格一起調整。"""
    def limit(d):
        return 0.105 if d >= (dt.date(2015, 6, 1) - EPOCH).days else 0.075

    # 1) 假跳動：i 那天跳超過漲跌停，且 15 天內回到 i-1 的 ±4% → 刪 i..j-1
    i, drop = 1, set()
    while i < len(close):
        r = (close[i] + divs.get(days[i], 0)) / close[i - 1] - 1
        if abs(r) > limit(days[i]):
            for j in range(i + 1, min(i + 16, len(close))):
                if abs(close[j] / close[i - 1] - 1) < 0.04:
                    drop.update(range(i, j))
                    print(f"  {code} 刪除假跳動 {EPOCH + dt.timedelta(days[i])} ~ {EPOCH + dt.timedelta(days[j-1])}")
                    i = j
                    break
        i += 1
    keep = [k for k in range(len(close)) if k not in drop]
    days = [days[k] for k in keep]
    close = [close[k] for k in keep]

    # 1b) 反方向：壞資料進去時沒超過漲跌停、出來時才超過 → 往回找 15 天內跟 i 相近的價格
    i, drop = 1, set()
    while i < len(close):
        r = (close[i] + divs.get(days[i], 0)) / close[i - 1] - 1
        if abs(r) > limit(days[i]):
            for j in range(i - 1, max(i - 16, 0), -1):
                if abs(close[j - 1] / close[i] - 1) < 0.04 and not divs.get(days[i]):
                    drop.update(range(j, i))
                    print(f"  {code} 刪除假跳動 {EPOCH + dt.timedelta(days[j])} ~ {EPOCH + dt.timedelta(days[i-1])}")
                    break
        i += 1
    keep = [k for k in range(len(close)) if k not in drop]
    days = [days[k] for k in keep]
    close = [close[k] for k in keep]

    # 2) 持續性跳空 → 之前的價格與配息乘上 factor
    for i in range(1, len(close)):
        dv = divs.get(days[i], 0)
        r = (close[i] + dv) / close[i - 1] - 1
        if abs(r) > limit(days[i]):
            f = (close[i] + dv) / close[i - 1]
            print(f"  {code} 公司行動調整 {EPOCH + dt.timedelta(days[i])} x{f:.4f}")
            for k in range(i):
                close[k] *= f
            for d in list(divs):
                if d < days[i]:
                    divs[d] *= f
    return days, close, divs


def main():
    ex = twse_exdiv()
    index, objs = [], {}
    for code, name, kind in LIST:
        h = yf.Ticker(f"{code}.TW").history(start=START.isoformat(), auto_adjust=False, actions=True)
        h = h[h["Close"].notna() & (h["Close"] > 0)]
        days = [(ts.date() - EPOCH).days for ts in h.index]
        close = [float(x) for x in h["Close"]]
        ydiv = {(ts.date() - EPOCH).days: float(v) for ts, v in h["Dividends"].items() if v > 0}
        pos = {d: k for k, d in enumerate(days)}

        # 證交所現金股利 → 換算成 Yahoo 的價格單位（用除息前收盤價比例）
        divs = {}
        for d, kind_ex, prev, val in ex.get(code, []):
            dd = (d - EPOCH).days
            if dd not in pos:  # Yahoo 偶爾缺那天 → 對到下一個交易日
                nxt = [x for x in days if dd < x <= dd + 7]
                if not nxt:
                    continue
                dd = nxt[0]
            k = pos[dd]
            if k == 0:
                continue
            scale = close[k - 1] / prev  # 例如 0050 拆股前：Yahoo 價格 = 證交所價格 / 4
            if kind_ex == "息":
                divs[dd] = val * scale
            else:  # 有配股的「權」「權息」：現金部分用 Yahoo 的（若有），配股交給 clean() 調整
                yv = next((ydiv[x] for x in range(dd - 3, dd + 4) if x in ydiv), 0)
                if yv:
                    divs[dd] = yv
        # Yahoo 有、證交所前後 45 天都沒有 → 用 Yahoo 的（例如 3711 在 2018 年成立前是舊日月光的配息）
        # 45 天內有的話，通常是 Yahoo 重複記錄（例如 0050 2022-08-02）
        extra = [d for d in ydiv if all(abs(d - x) > 45 for x in divs) and d in pos]
        for d in extra:
            divs[d] = ydiv[d]
        if extra:
            print(f"  {code} 採用 Yahoo 配息：{[str(EPOCH + dt.timedelta(d)) for d in extra]}")

        days, close, divs = clean(days, close, divs, code)
        dd = [days[0]] + [days[i] - days[i - 1] for i in range(1, len(days))]
        obj = {"code": code, "name": name, "kind": kind, "epoch": EPOCH.isoformat(), "dd": dd,
               "c": [rnd(x) for x in close],
               "div": [[d, round(v, 4)] for d, v in sorted(divs.items())]}
        objs[code] = obj
        first, last = EPOCH + dt.timedelta(days[0]), EPOCH + dt.timedelta(days[-1])
        index.append({"code": code, "name": name, "kind": kind,
                      "first": first.isoformat(), "last": last.isoformat()})
        print(code, first, last, len(days), "天,", len(divs), "次配息")

    # 安全檢查：有任何一檔看起來壞掉就整批不寫（自動更新時 workflow 會失敗並寄信）
    problems = []
    for it in index:
        code, new = it["code"], objs[it["code"]]
        if dt.date.fromisoformat(it["last"]) < TODAY - dt.timedelta(days=10):
            problems.append(f"{code} 最新資料只到 {it['last']}")
        old_f = OUT / f"{code}.json"
        if old_f.exists():
            old = json.loads(old_f.read_text(encoding="utf-8"))
            if len(new["dd"]) < len(old["dd"]) - 5:
                problems.append(f"{code} 天數變少：{len(old['dd'])} → {len(new['dd'])}")
            if len(new["div"]) < len(old["div"]):
                problems.append(f"{code} 配息次數變少：{len(old['div'])} → {len(new['div'])}")
    if problems:
        raise SystemExit("資料檢查沒過，不寫入：\n  " + "\n  ".join(problems))

    for code, obj in objs.items():
        (OUT / f"{code}.json").write_text(json.dumps(obj, separators=(",", ":")), encoding="utf-8")
    (OUT / "index.json").write_text(json.dumps({"updated": TODAY.isoformat(), "list": index},
                                               ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
