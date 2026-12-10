# GNQT：經文分段送 Gemini Notebook，合併成文章

在瀏覽器裡貼上經文，分成若干段，逐段送到 Gemini Notebook（舊名 NotebookLM）請它根據筆記本裡的資料來源解說，最後把各段的回答合併成一篇文章（Markdown 或純文字）。

```
從經文庫選或搜尋經文（或直接貼上）→ 分段（可依卷、品、科判）→ 在伺服器背景逐段問 Gemini Notebook → 合併成文章 → 下載 Word / PDF / .md / .txt（可轉繁簡）
```

另外有：

- **經文庫**：在管理頁上傳經論原文（單檔、多檔或整個資料夾），依資料夾整理、可編輯、刪除、排序，主頁第 1 步直接選來分段。
- **多個 Google 帳號**：在管理頁用網頁登入多個帳號，選一個當預設，主頁也能逐次切換。
- **六種主題**：三個淡色（宣紙、青瓷、蓮暉）、三個暗色（松煙、檀香、黛夜），右上角切換，瀏覽器會記住。

查詢透過社群工具 [notebooklm-mcp-cli](https://github.com/jacob-bd/gemini-notebook-mcp-cli) 的 `nlm` 指令完成。伺服器本身只用 Python 標準函式庫，不需要另外安裝套件。

有兩種用法：

- **用 Docker 放在自己的伺服器上**：任何裝置用瀏覽器打開就能用，可以透過 Cloudflare Tunnel 從外面連。主頁預設不問密碼，管理頁 `/admin` 要密碼。見下面「[用 Docker 架在伺服器上](#用-docker-架在伺服器上)」。
- **直接在 Mac 上跑**：只有這台 Mac 能用。見「[在 Mac 上直接執行](#在-mac-上直接執行)」。

## 用 Docker 架在伺服器上

每次推送程式到 GitHub，GitHub Actions 會自動跑測試、建好映像檔，發布到 `ghcr.io/jmedzen/gnqt`（同時有 amd64 和 arm64 版）。伺服器上直接下載就好，不用自己建置。映像檔裡沒有任何登入資料。

### 1. 下載設定檔並設定管理密碼

不用下載整份程式，只要兩個設定檔：

```bash
mkdir gnqt && cd gnqt
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/jmedzen/gnqt/claude/project-thread-ep1lyd/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/jmedzen/gnqt/claude/project-thread-ep1lyd/.env.example
```

編輯 `.env`：

- `GNQT_ADMIN_PASSWORD`：管理頁的密碼，改成你自己的長密碼。沒設的話管理頁會關閉，主頁照常能用。
- `GNQT_PROTECT_QUERIES`：預設 `0`，打開主頁不用密碼。改成 `1` 的話，主頁和查詢也要輸入同一組密碼。

舊的 `.env` 只有 `GNQT_PASSWORD` 也可以，會自動當成管理密碼。

### 2. 下載映像檔並啟動

```bash
docker compose pull
docker compose up -d
```

用瀏覽器打開 `http://伺服器位址:8590` 就能用。管理頁在 `http://伺服器位址:8590/admin`，帳號隨便填，密碼填 `.env` 裡的 `GNQT_ADMIN_PASSWORD`。管理頁可以管理經文庫、登入與切換 Google 帳號、看最近的查詢和來源 IP。看記錄用 `docker compose logs -f`。

這時還沒登入 Google，介面會顯示讀不到筆記本清單。想先試介面，可以在 `.env` 裡把 `GNQT_BACKEND` 改成 `mock`（模擬回答），再執行一次 `docker compose up -d`。

不用 docker compose 也可以直接跑：

```bash
docker run -d --name gnqt --restart unless-stopped -p 8590:8590 \
  -e GNQT_ADMIN_PASSWORD='你的長密碼' -v gnqt-data:/data ghcr.io/jmedzen/gnqt:latest
```

想自己從原始碼建置的話：`git clone https://github.com/jmedzen/gnqt.git`，進資料夾設好 `.env`，執行 `docker compose up -d --build`。

### 3. 登入 Google 帳號（在管理頁，用你的 Mac 瀏覽器）

伺服器（NAS）上沒有螢幕和瀏覽器，Google 也不讓別的網站代為登入，所以做法是：**在你自己的 Mac 瀏覽器登入 Gemini Notebook，把登入資料複製貼到 GNQT 的管理頁**。GNQT 會交給容器裡的 nlm（`nlm login --manual`）驗證並保存。可以登入多個帳號。

**Chrome（Mac）：**

1. 打開 <https://notebooklm.google.com>，用要加入的 Google 帳號登入，確認看得到筆記本。
2. 按 `⌥⌘I` 打開開發者工具，切到 **Network（網路）** 分頁，再按 `⌘R` 重新整理。
3. 在清單最上面 `notebooklm.google.com` 那一筆按右鍵，選 **Copy → Copy as cURL**。
4. 打開 GNQT 的管理頁 `/admin` →「Google 帳號」→「登入新帳號」，填帳號名稱（英文或數字，例如 `main`），貼上，按「登入這個帳號」。

**Safari（Mac）：** 先到「設定 → 進階」勾選「顯示網頁開發者功能」，其餘一樣：`⌥⌘I` →「網路」→ 重新整理 → 在 `notebooklm.google.com` 那一筆按右鍵 →「拷貝為 cURL」。

登入後在管理頁可以：

- 看每個帳號對應的 Google 帳號（Email）、按「檢查登入」確認還有效。
- 「設為預設」：主頁沒特別選時用這個帳號。第一個登入的帳號自動成為預設。
- 「改顯示名稱」：主頁上只看得到顯示名稱，看不到 Email。
- 「刪除」：刪掉那個帳號的登入資料。

主頁有兩個以上帳號時，第 2 步會出現「Google 帳號」選單，可以逐次切換；換帳號會重新讀那個帳號的筆記本清單。

**請注意：**

- 貼上的內容等於你的 Google 登入，拿到的人就能用你的帳號。GNQT 只把它寫進暫存檔交給 nlm，用完立刻刪除；不會存在網頁上、不會出現在記錄或管理頁裡。nlm 保存的登入在 `/data` 底下，所以伺服器和 `data` 資料夾本身要顧好。
- 登入通常可以用好幾個星期。查詢出現「登入失效」時，照上面再做一次，帳號名稱填一樣的就會覆蓋。
- 在 NAS 上用、從 Mac 登入是可以的：登入發生在 Mac 的瀏覽器，NAS 只是拿著同一份登入去查詢。少數情況 Google 會因為換了地點要求重新驗證，在家裡同一個網路通常比較穩。

**為什麼不在網頁裡直接登入：** 評估過在容器裡跑一個瀏覽器、透過網頁遠端操作（noVNC）來登入 Google。這樣映像檔會多 500 MB 以上、需要更多記憶體，Google 也常把這種自動化瀏覽器的登入擋下來；而複製 cURL 只要一分鐘、在你自己的瀏覽器完成，所以採用後者。書籤小工具（bookmarklet）也不行，因為 Google 的登入 cookies 是瀏覽器不讓網頁程式讀的（HttpOnly）。

想用指令也可以：

```bash
docker compose exec -T gnqt sh -c 'cat > /tmp/cookies.txt' < cookies.txt
docker compose exec gnqt nlm login --manual --file /tmp/cookies.txt --profile main
docker compose exec gnqt rm /tmp/cookies.txt
```

### 4. 從外面連進來（Cloudflare Tunnel）

**先想清楚誰能用：** 主頁預設不問密碼，所以任何知道網址的人都能打開，並且用你登入的 Google 帳號查詢 Gemini Notebook：會用掉你的用量、看得到你的筆記本清單和回答內容。只想自己用的話，把 `.env` 的 `GNQT_PROTECT_QUERIES` 改成 `1`，或在 Cloudflare Zero Trust 裡替這個網址加上 Access 登入保護。

**設定 Cloudflare Tunnel：** 到 Cloudflare Zero Trust →「Networks → Tunnels」，在你的 Tunnel 新增一個 Public Hostname，Service 類型選 `HTTP`，網址填：

| cloudflared 跑在哪裡 | Service 網址 |
|---|---|
| 用本專案的 compose 一起跑（見下面） | `http://gnqt:8590` |
| NAS 上另一個容器或 NAS 套件 | `http://NAS的區網IP:8590`（不要填 `localhost`，那是 cloudflared 自己） |
| 同一台機器、直接裝在系統上 | `http://127.0.0.1:8590` |

想讓 cloudflared 跟 GNQT 一起用 compose 管理：在 `.env` 填 `CLOUDFLARE_TUNNEL_TOKEN`（建立 Tunnel 時 Cloudflare 給的 token），然後：

```bash
docker compose --profile tunnel up -d
```

這樣 cloudflared 和 gnqt 在同一個 Docker 網路裡，Service 填 `http://gnqt:8590`。只透過 Tunnel 連時，可以把 `.env` 的 `GNQT_BIND` 改成 `127.0.0.1`，不直接對外開放 8590 埠（cloudflared 用其他方式連進來時要保持 `0.0.0.0`）。

**已經處理好的 Cloudflare 相關問題：**

- Cloudflare 對單一請求有 100 秒的等待上限，超過會出現 524 錯誤。查詢現在改成「送出後由網頁定時詢問結果」，每個請求都很短，查多久都不會被切斷。
- 經過 Tunnel 時，網址可能被改寫，舊版會把按「送出」當成別的網站送來的請求而擋下（403）。現在改看瀏覽器自己標記的來源。萬一還是出現「來源網址不符」，把你的網址填進 `.env` 的 `GNQT_ALLOWED_ORIGINS`，例如 `https://gnqt.example.com`。
- 管理頁顯示的來源 IP 是訪客真正的 IP（Cloudflare 的 `CF-Connecting-IP`）。

**其他注意事項：**

- 管理密碼用 HTTP Basic 方式傳送，一定要經過 HTTPS（Cloudflare Tunnel 本身就是 HTTPS）。
- 用其他反向代理（Nginx、Caddy）也可以，現在不需要再調長逾時。
- notebooklm-mcp-cli 的文件寫明，放在 VPS、容器裡遠端使用不是它正式支援的方式，Google 也可能隨時要求重新登入。

### 更新

在伺服器上放 `docker-compose.yml` 的資料夾執行：

```bash
docker compose pull
docker compose up -d
```

經文庫、專案、Google 登入和帳號設定都在 `/data`（volume，或你掛載的 `./data` 資料夾）裡，更新不會掉。用 `./data:/data` 掛載資料夾時，可以用 `PUID`、`PGID` 指定容器用哪個使用者執行（例如群暉 `PUID=1026`、`PGID=100`，預設 1000／1000）；啟動時會自動把 `data` 裡的檔案改成這個使用者擁有，不用再手動 `chown`。想固定用某一版，在 `.env` 把 `GNQT_IMAGE` 改成例如 `ghcr.io/jmedzen/gnqt:sha-abc1234`（每次建置的標籤可在 GitHub 倉庫的 Packages 頁面看到）。

自己從原始碼建置時，要換 notebooklm-mcp-cli 的版本：`docker compose build --build-arg NLM_VERSION=新版本號`，再 `docker compose up -d`。

## 在 Mac 上直接執行

### 安裝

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

### 執行

```bash
python3 server.py --open
```

瀏覽器會打開 <http://127.0.0.1:8590>。按 `Ctrl+C` 結束。

如果這台 Mac 沒有 `python3`（第一次執行時系統會要求安裝開發者工具），也可以改用 uv 執行：`uv run server.py --open`。

想先試試介面、不真的查詢的話，用模擬模式（回答是假的，不連網）：

```bash
python3 server.py --backend mock --open
```

也可以用 `./start.sh`（真正查詢）或 `./start.sh mock`（模擬）。

在 Mac 上直接執行時，想用繁簡轉換（匯出選繁體／簡體、搜尋同時找繁簡）要另外裝一個純 Python 套件：`python3 -m pip install --user opencc-python-reimplemented`。沒裝也能用，只是那兩個選項會停用。

### 常用選項（直接執行時）

| 選項 | 說明 |
|---|---|
| `--backend nlm` / `--backend mock` | 真正查詢（預設）／模擬回答 |
| `--port 8590` | 換埠號 |
| `--timeout 180` | 每段最多等幾秒（資料來源多的筆記本可調大） |
| `--profile 名稱` | 還沒在管理頁設預設帳號時，用哪一個 `nlm` 帳號設定檔 |
| `--library-dir 路徑` | 經文庫放哪裡（預設 `./data/library`） |
| `--nlm-bin 路徑` | 找不到 `nlm` 時指定完整路徑（通常是 `~/.local/bin/nlm`） |

## 經文庫

在管理頁 `/admin` 的「經文庫」：

- **上傳**：選單檔或多檔、選整個資料夾，或直接把檔案、資料夾拖進虛線框。資料夾裡的子資料夾結構會保留成經文庫的資料夾（例如 `般若部/心經.txt`）。也可以先在「放到資料夾」填一個上層資料夾。上傳時依檔名的自然順序排列（`2` 排在 `10` 前面）。
- **接受的檔案**：`.txt`、`.md`、`.markdown`、`.text` 純文字檔，每檔最多 20 MB（`.env` 的 `GNQT_MAX_UPLOAD_MB` 可改）。其他檔案（圖片、Word、PDF）會略過並列出。
- **編碼**：自動判斷 UTF-8（有沒有 BOM 都可以）、UTF-16，以及 Big5（含香港增補字）和 GB18030（GBK、GB2312），一律轉成 UTF-8 存放，換行統一。上傳記錄會標出哪些檔案轉過編碼。
- **同名檔案**：同一資料夾已有同檔名時，可選「略過」（預設）、「取代內容」或「另存一份」。
- **整理**：每篇可以編輯經名、類別（經、論、律、疏、其他，依經名自動猜，可改）、資料夾和全文；可刪除、上下移動；整個資料夾可上下移動、改名（含子資料夾）、刪除。
- 也可以按「直接貼上新增」。

**存放方式**：都在 `/data/library`（直接執行時是 `./data/library`，可用 `--library-dir` 或 `GNQT_LIBRARY_DIR` 改）：

```
/data/library/index.json        清單：每篇的經名、資料夾、類別、原檔名、原編碼、字數、時間；順序就是清單順序
/data/library/texts/<id>.txt    每篇全文，UTF-8
```

都是純文字，可以直接備份這個資料夾。

**權限**：上傳、編輯、刪除、排序都要管理密碼；讀取（主頁選經文）不用密碼，跟主頁一樣開放。想改成讀取也要密碼，把 `GNQT_PROTECT_QUERIES` 設成 `1`。

**和分段的關係**：主頁第 1 步的「從經文庫選」按資料夾列出所有經文，按「載入」會把經名和全文放進下面的欄位，之後照常分段。載入的是一份複本，在主頁改動不會改到經文庫。

**全文搜尋**：主頁第 1 步的「搜尋經文庫」會找出某個詞出現在哪幾篇、各幾處，並列出前後文；按「載入」直接載入那一篇。搜尋時忽略換行和空白（詞被換行切開也找得到），繁體、簡體都會找（例如搜「虚妄」也找得到「虛妄」）。

## 專案與背景查詢

- **專案存在伺服器上**：主頁最上面的「專案」清單就是存在 `/data/projects` 的專案（每個專案一個 `.json`，含經文、段落、回答和文章）。改動會自動存上去，換一台電腦打開主頁會接著做。按「＋ 新專案」開新的，「刪除專案」刪掉目前這個。以前只存在瀏覽器裡的內容，第一次打開新版時會自動存成一個專案。
- **兩台同時改**：後存的那一邊會收到「剛在別的裝置改過」，畫面換成最新的內容。
- **整部經在伺服器背景跑**：按「送出」後由伺服器一段一段查，關掉網頁、Mac 睡著都會繼續；再打開就看到進度。查詢中段落不能改，可以按「停止」（等目前這一段查完就停）。
- **自動重試**：Google 回報用量限制時，伺服器等 60 秒再試，之後 120、240、480 秒，最多 4 次（`GNQT_RETRY_WAIT` 可改第一次等的秒數）；沒回應、逾時則重試 1 次。連續 3 段失敗（例如登入失效）會自動暫停，處理好再按「送出尚未完成的段落」。
- 伺服器重開時正在跑的查詢會中斷，畫面會提示，按「送出尚未完成的段落」接著跑。
- **權限**：專案和主頁一樣開放；想要密碼才能用，把 `GNQT_PROTECT_QUERIES` 設成 `1`。

## 使用方式

**1. 貼上經文並分段**

- 可以從經文庫選，也可以直接貼上或讀取 `.txt` 檔。
- 分段方式：
  - **按段落**（預設）：空行分段；整篇都沒有空行時，每行一段。
  - **按句子湊成固定長度**：不管換行，按句號、問號、驚嘆號、分號把句子湊成每段約 N 字。
  - **每行一段**。
  - **按自訂分隔符號**：在經文裡想切開的地方放 `|`（或你指定的符號）。
  - **依卷、品、科判**：認出單獨一行的標題，例如「大方廣佛華嚴經卷第一」「卷上」「序品第一」「法會因由分第一」「正宗分」「第三章」，以及科判「甲一、」「乙二、」（天干越後面層次越深）和短的「一、總說」。標題行本身不送出，底下的經文照段落切，每段記著它所在的卷、品、科判；合併時換章就加上章節標題（`##` 卷、`###` 品、`####` 科判…），段號每章重新算。提示可以用 `{heading}` 帶入所在的卷、品。整篇找不到這類標題時，自動改成按段落切。
- 「每段最多字數」預設 300；超過的段落會在句末標點處切開，單句太長再按逗號切。設 0 表示不限制。
- 分段後每一段都可以直接修改文字，也可以 **在游標處拆開**、**併入下一段**、上下移動、刪除或新增。

**2. 送到 Gemini Notebook**

- 登入了兩個以上 Google 帳號時，先選帳號（預設用管理頁設定的那個）。
- 從清單選筆記本，或直接輸入筆記本 ID（也可以用 `nlm alias set 名稱 ID` 設好的別名）。
- **每段的提示可以修改**。可用的代換：
  `{segment}` 本段經文、`{index}` 第幾段、`{total}` 總段數、`{title}` 經名、`{prev}` 上一段經文、`{next}` 下一段經文、`{heading}` 所在的卷、品、科判。
  預設提示請 Gemini Notebook 用繁體中文：白話解釋文意、說明名相與義理、指出可對照的經論或祖師開示。
- 預設每段開一個新對話，彼此獨立。勾選「各段接續在同一個對話裡」則會依序在同一個對話中問，後面的段落看得到前面的問答。
- 「同時送出」預設 1 段。Google 有用量限制，同時送太多容易被暫時擋下。
- 「送出尚未完成的段落」只送還沒有回答、失敗、或經文改過的段落；失敗的段落會顯示原因，修正後再按一次即可。
- 回答框可以直接修改或貼上。

**3. 合併成文章**

- 段落標題可選「第一段、第二段…」、經文開頭幾個字，或不加。
- 可選擇每段前是否引用原經文（以 `>` 引文呈現），以及是否移除回答裡的 `[1]`、`[2, 3]` 這類引用標記。
- 合併後可以在框裡再修改，然後複製或下載 `.md`／`.txt`。
- **下載 Word**：產生 `.docx`，經名置中、章節用標題樣式（Word 的導覽窗格可跳章）、原經文用楷體引文、內文首行縮排。
- **列印／存成 PDF**：開一個排好版的列印頁，在列印對話框選「存成 PDF」。
- **字體**：可選原樣、繁體、簡體，套用在 Word、PDF、`.md`、`.txt`（只換字，不改詞，例如「軟體」不會變「软件」）。

內容存在伺服器的專案裡，瀏覽器也留一份。右上角「主題」可以換配色：淡色有宣紙、青瓷、蓮暉，暗色有松煙、檀香、黛夜；第一次打開會依系統的淡色／深色模式選宣紙或松煙，之後記住你的選擇。換電腦或備份時，用右上角的「匯出專案」／「匯入專案」。

## 注意事項

- notebooklm-mcp-cli 是社群做的非官方工具，用的是 Google 未公開的介面，Google 改版時可能暫時失效；遇到問題先試 `uv tool upgrade notebooklm-mcp-cli` 和 `nlm login`。
- 直接在 Mac 上跑時，登入資訊存在這台 Mac 上（可能用鑰匙圈加密），沒辦法直接搬進 Docker；Docker 版請照上面第 3 步在管理頁登入。
- 查詢失敗時，畫面會顯示 `nlm` 回報的原因。常見的有：登入過期（執行 `nlm login`）、用量達上限（稍後再試）、等待逾時（加大 `--timeout`）。

## 檔案

```
server.py          本機網頁伺服器（Python 標準函式庫）
gnqt_backends.py   查詢後端：MockBackend（模擬）與 NlmBackend（呼叫 nlm）
gnqt_library.py    經文庫：存放、編碼轉換、排序
gnqt_accounts.py   多個 Google 帳號（nlm 設定檔）的登入、預設與顯示名稱
gnqt_projects.py   專案存放與背景查詢（限流自動重試）
gnqt_export.py     Word 匯出、繁簡轉換、搜尋用的繁簡寫法
static/index.html  網頁介面
static/app.js      介面操作
static/core.js     分段、提示套版、合併（純函式，可單獨測試）
static/style.css   樣式（六個主題）
static/theme.js    主題切換與記憶
static/admin.html  管理頁（/admin，要密碼）
static/admin.js    管理頁操作
Dockerfile         Docker 映像檔
.github/workflows/docker-image.yml  推送時自動測試、建置並發布映像檔
docker-compose.yml Docker Compose 設定
.env.example       Docker 設定範例（複製成 .env）
tests/             測試
```

## 測試

```bash
node tests/test_core.js                          # 分段與合併
python3 -m unittest discover -s tests -v         # 後端與伺服器（用假的 nlm）
npm install --prefix /tmp/uitest jsdom
NODE_PATH=/tmp/uitest/node_modules node tests/ui_e2e.js         # 網頁介面端到端（模擬後端）
NODE_PATH=/tmp/uitest/node_modules node tests/ui_admin_e2e.js   # 管理頁：經文庫、帳號、主題
```

GitHub Actions 每次推送也會用模擬後端替六個主題截圖（`tests/screenshots.js`），可在該次執行的 Artifacts 下載 `gnqt-theme-screenshots`。

測已經在跑的伺服器（例如 Docker 模擬模式）：

```bash
GNQT_E2E_BASE=http://127.0.0.1:8590 NODE_PATH=/tmp/uitest/node_modules node tests/ui_e2e.js
```
