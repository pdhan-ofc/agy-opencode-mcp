# agy-workers

MCP server berbasis **OpenCode SDK (`@opencode-ai/sdk/v2`)** yang memberi `agy` sebuah **tim AI worker** untuk membantu mengerjakan kode secara nyata (tulis kode, refactor, tulis test, review, riset paralel, sampai debat dewan arsitektur).

Semua model tetap dijalankan lewat **OpenCode**, sehingga memakai provider/autentikasi klien yang sudah kamu atur di OpenCode — tanpa API key di proyek ini, dan tanpa cold-start proses CLI `opencode run` di tiap panggilan.

---

## Apa yang Berubah dari `agy-council` (CLI) ke `agy-workers` (SDK)?

- **Persistent OpenCode Server (SDK v2)**: otomatis menyambung ke `opencode serve` yang sudah jalan (`OPENCODE_URL` atau `127.0.0.1:4096`), atau auto-spawn server sendiri via `createOpencodeServer()`.
- **Worker Bisa Baca & Edit Repo Langsung**: tidak lagi terisolasi buta di `/tmp`. Mendukung mode `code` (edit + jalankan test), `plan`, dan `readonly` dengan aturan izin (`PermissionRuleset`) per sesi + auto-handler SSE sehingga mode headless tidak pernah hang menunggu konfirmasi `y/n`.
- **Sesi Multi-Turn + Diff + Revert**: `agy` bisa follow-up hasil kerja worker (`worker_followup`), memeriksa patch baris per baris (`worker_diff`), menghentikan paksa (`abort`), atau membatalkan perubahan (`revert`).
- **Isolasi Git Worktree**: tugas paralel di mode `code` otomatis mendapat git worktree & branch sementara agar tidak saling menimpa.
- **Anti MCP Timeout**: tugas panjang bisa dijalankan di background (`background: true`) atau otomatis lanjut di background bila melewati batas tunggu, lalu dipantau dengan `worker_status`.

---

## Daftar MCP Tools (9 Tools)

| Tool | Fungsi |
| :--- | :--- |
| `worker_list` | Daftar profil worker, provider & model OpenCode yang terhubung secara dinamis, agent, dan sesi aktif. |
| `worker_delegate` | **Tool utama buat nyuruh kerja kode**: implementasi fitur, refactor, debugging, test, atau analisis (`mode: "code" \| "plan" \| "readonly"`, `isolated_worktree`, `background`). |
| `worker_followup` | Lanjutkan instruksi di `session_id` yang sama tanpa mengulang konteks. |
| `worker_status` | Pantau progres worker background (atau tunggu hingga `wait_seconds`), atau lihat semua sesi & log terbaru. |
| `worker_diff` | Ambil daftar perubahan file & unified diff (`session.diff`) dari sebuah sesi worker. |
| `worker_control` | `abort` (hentikan paksa), `revert` (batalkan edit sesi), atau `delete` (hapus sesi & worktree sementara). |
| `worker_review` | Code review / bug hunt / security audit **read-only** langsung ke repo + `git diff HEAD`. |
| `worker_parallel` | Fan-out 2–8 subtask independen secara paralel (auto git worktree bila >1 task `code` di repo sama). |
| `council_debate` | Debat multi-model independen → saling bantah → putusan juri. Kini opsional bisa diberi `directory` agar anggota dewan bisa membaca repo secara read-only. |

---

## Cara Pakai Sehari-hari di `agy`

Begitu MCP terdaftar di `~/.gemini/config/mcp_config.json`, kamu tidak perlu mengetik nama tool secara manual — cukup **ngobrol biasa ke `agy`**, misalnya:

- **Cek worker & model yang siap:**
  > *"Cek daftar worker dan model yang aktif"* (`worker_list`)
- **Suruh worker mengerjakan kode (bisa sambil kerja bareng):**
  > *"Suruh `coder` buatkan unit test untuk `src/auth.ts`, pakai worktree terpisah biar aman"* (`worker_delegate`)
- **Suruh kerja tugas besar di background (hemat kuota pakai `flex`):**
  > *"Suruh `flex` refactor folder `src/api/` di background, nanti kabari kalau selesai"* (`worker_delegate` + `worker_status`)
- **Revisi hasil kerja worker (konteks nyambung):**
  > *"Bilang ke worker tadi, test line 42 masih gagal karena mock timeout, suruh perbaiki"* (`worker_followup`)
- **Cek perubahan & batalkan kalau tidak cocok:**
  > *"Lihat diff dari worker tadi"* (`worker_diff`) / *"Revert hasil worker tadi dan hapus worktree-nya"* (`worker_control`)
- **Minta code review lintas-model (read-only):**
  > *"Minta `reviewer` audit keamanan dan bug pada perubahan git terakhirku"* (`worker_review`)
- **Kerja paralel beberapa tugas sekaligus:**
  > *"Jalankan 3 worker paralel: satu riset database, satu cek auth, satu review frontend"* (`worker_parallel`)
- **Debat keputusan arsitektur besar:**
  > *"Panggil `council_debate` untuk memutuskan apakah pakai Redis atau SQLite untuk queue di repo ini"* (`council_debate`)

---

## Instalasi Cepat (1 Perintah — untuk Manusia atau Agen)

```bash
chmod +x install.sh
./install.sh --with-agents
```

Script `install.sh` akan otomatis:
1. Menjalankan `npm ci` & `npm run build`
2. Membuat `~/.agy-workers/config.json` dari `config.example.json` (jika belum ada)
3. Mendaftarkan `agy-workers` ke `~/.gemini/config/mcp_config.json` (aman, tidak menimpa MCP server lain)
4. *(dengan `--with-agents`)* Menambahkan panduan delegasi ke `~/.gemini/config/AGENTS.md`

---

## Instalasi Manual di VPS

### 1. Pastikan OpenCode CLI terpasang & provider sudah dikonfigurasi

```bash
opencode --version
opencode models      # lihat daftar provider/model yang tersedia
```

### 2. Build `agy-workers`

```bash
cd /home/ai/workspace/mcp
npm install
npm run build
node dist/index.js init
```

Perintah `init` akan menyalin contoh konfigurasi ke `~/.agy-workers/config.json`. Edit file tersebut dan ganti `GANTI_PROVIDER/...` dengan nama model asli dari `opencode models`:

```bash
nano ~/.agy-workers/config.json
```

> **Tip:** Kamu tetap bisa memanggil model apa pun secara langsung tanpa mendaftarkannya dulu di `config.json` dengan mengirim `worker: "provider/model"` pada tool MCP.

### 3. (Opsional) Jalankan `opencode serve` sebagai daemon bersama

Secara default `agy-workers` akan otomatis menyambung ke `http://127.0.0.1:4096` bila sudah aktif, atau menyalakan server OpenCode embedded sendiri bila belum. Jika kamu sering membuka banyak sesi `agy`, menjalankan satu `opencode serve` di background (tmux/systemd) lebih hemat RAM:

```bash
opencode serve --hostname 127.0.0.1 --port 4096
```

---

## Daftarkan ke `agy` (Antigravity)

Tambahkan ke **`~/.gemini/config/mcp_config.json`**:

```json
{
  "mcpServers": {
    "agy-workers": {
      "command": "node",
      "args": ["/home/ai/workspace/mcp/dist/index.js"],
      "env": {
        "AGY_WORKERS_DEFAULT_DIR": "/home/ai/workspace"
      }
    }
  }
}
```

### Environment Variables Opsional

- `OPENCODE_URL`: paksa connect ke URL server OpenCode tertentu (mis. `http://127.0.0.1:4096`).
- `OPENCODE_SERVER_PASSWORD` / `OPENCODE_SERVER_USERNAME`: Basic Auth jika `opencode serve` diproteksi password.
- `AGY_WORKERS_HOME`: lokasi folder config & log (default `~/.agy-workers`).

---

## Live Monitoring di Terminal

- **Terminal Live Stream:**
  ```bash
  node /home/ai/workspace/mcp/dist/index.js watch
  ```
- **Rekaman Log:** tersimpan di `~/.agy-workers/logs/*.jsonl`.

---

## Instruksi untuk `agy` (`AGENTS.md`)

Salin isi [AGENTS.example.md](./AGENTS.example.md) ke `~/.gemini/config/AGENTS.md` atau `AGENTS.md` di repo proyekmu agar `agy` tahu cara mendelegasikan tugas, memeriksa diff, dan memverifikasi hasil kerja worker.
