# 時光機投資模擬器

如果當年投了這筆錢…用真實的台股歷史資料（2010 年起）回測，跟 0050、0056、定存比較，並根據歷史報酬推估未來。

- 打開網頁：`index.html`（本機要用 `python -m http.server`，因為要 fetch 資料）
- 更新資料：每週六自動（GitHub Actions）；手動就 `pip install yfinance pandas` → `python tools/fetch_data.py`
- 設計與計算細節：`docs/design.md`

本工具僅供學習，過去績效不代表未來。
