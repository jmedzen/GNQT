# GNQT：經文分段送 Gemini Notebook，合併成文章

在瀏覽器裡貼上經文，分成若干段，逐段送到 Gemini Notebook（舊名 NotebookLM）請它根據筆記本裡的資料來源解說，最後把各段的回答合併成一篇文章（Markdown 或純文字）。

```
貼上經文 → 分段（可手動調整）→ 逐段問 Gemini Notebook → 合併成文章 → 下載 .md / .txt
```

伺服器只在你自己的電腦上跑（預設只聽 `127.0.0.1`），查詢透過社群工具 [notebooklm-mcp-cli](https://github.com/jacob-bd/gemini-notebook-mcp-cli) 的 `nlm` 指令完成。伺服器本身只用 Python 標準函式庫，不需要另外安裝套件。

## 在 Mac 上安裝

1. **安裝 uv**（用來安裝 `nlm`；它會自己準備 `nlm` 需要的 Python 3.11 以上版本）

   ```bash
   brew install uv
   ```

   沒有 Homebrew 的話：`curl -LsSf https://astral.sh/uv/install.sh | sh`

2. **安裝 notebooklm-mcp-cli 並登入 Google**

   ```bash
   uv tool install notebooklm-mcp-cli
   nlm login
   ```

   `nlm login` 會打開瀏覽器，用你使用 Gemini Notebook 的 Google 帳號登入即可。之後可以用 `nlm login --check` 確認登入是否還有效。

3. **確認可以看到筆記本**

   ```bash
   nlm notebook list
   ```

4. **下載本工具**

   ```bash
   git clone https://github.com/jmedzen/gnqt.git
   cd gnqt
   ```

## 執行

```bash
python3 server.py --open
```

瀏覽器會打開 <http://127.0.0.1:8765>。按 `Ctrl+C` 結束。

如果這台 Mac 沒有 `python3`（第一次執行時系統會要求安裝開發者工具），也可以改用 uv 執行：`uv run server.py --open`。

想先試試介面、不真的查詢的話，用模擬模式（回答是假的，不連網）：

```bash
python3 server.py --backend mock --open
```

也可以用 `./start.sh`（真正查詢）或 `./start.sh mock`（模擬）。

### 常用選項

| 選項 | 說明 |
|---|---|
| `--backend nlm` / `--backend mock` | 真正查詢（預設）／模擬回答 |
| `--port 8765` | 換埠號 |
| `--timeout 180` | 每段最多等幾秒（資料來源多的筆記本可調大） |
| `--profile 名稱` | `nlm` 有多個 Google 帳號設定檔時指定用哪一個 |
| `--nlm-bin 路徑` | 找不到 `nlm` 時指定完整路徑（通常是 `~/.local/bin/nlm`） |

## 使用方式

**1. 貼上經文並分段**

- 可以直接貼上，也可以讀取 `.txt` 檔。
- 分段方式：
  - **按段落**（預設）：空行分段；整篇都沒有空行時，每行一段。
  - **按句子湊成固定長度**：不管換行，按句號、問號、驚嘆號、分號把句子湊成每段約 N 字。
  - **每行一段**。
  - **按自訂分隔符號**：在經文裡想切開的地方放 `|`（或你指定的符號）。
- 「每段最多字數」預設 300；超過的段落會在句末標點處切開，單句太長再按逗號切。設 0 表示不限制。
- 分段後每一段都可以直接修改文字，也可以 **在游標處拆開**、**併入下一段**、上下移動、刪除或新增。

**2. 送到 Gemini Notebook**

- 從清單選筆記本，或直接輸入筆記本 ID（也可以用 `nlm alias set 名稱 ID` 設好的別名）。
- **每段的提示可以修改**。可用的代換：
  `{segment}` 本段經文、`{index}` 第幾段、`{total}` 總段數、`{title}` 經名、`{prev}` 上一段經文、`{next}` 下一段經文。
  預設提示請 Gemini Notebook 用繁體中文：白話解釋文意、說明名相與義理、指出可對照的經論或祖師開示。
- 預設每段開一個新對話，彼此獨立。勾選「各段接續在同一個對話裡」則會依序在同一個對話中問，後面的段落看得到前面的問答。
- 「同時送出」預設 1 段。Google 有用量限制，同時送太多容易被暫時擋下。
- 「送出尚未完成的段落」只送還沒有回答、失敗、或經文改過的段落；失敗的段落會顯示原因，修正後再按一次即可。
- 回答框可以直接修改或貼上。

**3. 合併成文章**

- 段落標題可選「第一段、第二段…」、經文開頭幾個字，或不加。
- 可選擇每段前是否引用原經文（以 `>` 引文呈現），以及是否移除回答裡的 `[1]`、`[2, 3]` 這類引用標記。
- 合併後可以在框裡再修改，然後複製或下載 `.md`／`.txt`。

所有內容會自動存在瀏覽器裡，重新整理或關掉再開都還在。換電腦或備份時，用右上角的「匯出專案」／「匯入專案」。

## 注意事項

- notebooklm-mcp-cli 是社群做的非官方工具，用的是 Google 未公開的介面，Google 改版時可能暫時失效；遇到問題先試 `uv tool upgrade notebooklm-mcp-cli` 和 `nlm login`。
- 登入資訊存在這台 Mac 上，所以這個工具要在 Mac 上直接執行，不適合包進 Docker。
- 查詢失敗時，畫面會顯示 `nlm` 回報的原因。常見的有：登入過期（執行 `nlm login`）、用量達上限（稍後再試）、等待逾時（加大 `--timeout`）。

## 檔案

```
server.py          本機網頁伺服器（Python 標準函式庫）
gnqt_backends.py   查詢後端：MockBackend（模擬）與 NlmBackend（呼叫 nlm）
static/index.html  網頁介面
static/app.js      介面操作
static/core.js     分段、提示套版、合併（純函式，可單獨測試）
static/style.css   樣式
tests/             測試
```

## 測試

```bash
node tests/test_core.js                          # 分段與合併
python3 -m unittest discover -s tests -v         # 後端與伺服器（用假的 nlm）
npm install --prefix /tmp/uitest jsdom
NODE_PATH=/tmp/uitest/node_modules node tests/ui_e2e.js   # 網頁介面端到端（模擬後端）
```
