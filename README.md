# Lab Recall

Type lab programs from memory and check them token by token against stored references, with consistent-rename tolerance, expected outputs, strict-mode anti-paste enforcement, and 3-round reward tracking.

## Local Development

Backend (port 5001):
```bash
cd backend && pip install -r requirements.txt && python validate_data.py && python app.py
```

Frontend (Vite dev server on port 5173):
```bash
cd frontend && npm install && npm run dev
```

Default dev login accounts (when `LAB_RECALL_USERS` is unset in non-production mode): `user1` / `labrecall` and `user2` / `labrecall`.

## Production Deployment (Single Service)

Build the frontend and let Flask/Gunicorn serve both `/api/*` and `frontend/dist`:
```bash
cd frontend && npm run build
cd ../backend && python validate_data.py && gunicorn --bind 0.0.0.0:5001 --workers 1 --threads 4 app:app
```

Use `--workers 1` with multiple threads so in-memory attempts, login rate limiting, and per-user progress file locks stay consistent.

### Option A: Fly.io (`fly.toml` + `Dockerfile` included)
```bash
fly auth login
# Edit `app = "..."` in fly.toml to a unique app name if needed, then:
fly apps create <your-unique-app-name>
fly volumes create lab_recall_data --region bom --size 1
fly secrets set \
  LAB_RECALL_SECRET_KEY="$(openssl rand -hex 32)" \
  LAB_RECALL_USERS="you:yourpass,friend:friendpass"
fly deploy --ha=false
```
`--ha=false` is required so Fly runs **1 Machine + 1 Volume** mounted at `/data` (`LAB_RECALL_PROGRESS_DIR=/data`, `LAB_RECALL_REQUIRE_MOUNT=1`); otherwise Fly provisions two machines with separate unshared volumes. Both users' `progress-<user>.json` files persist on that single `/data` volume across restarts and future `fly deploy --ha=false` updates. Note that Fly.io's Free plan (up to $5/mo credit, volumes max 5 GB) requires a card on file after the initial 7-day $1 trial.

### Option B: PythonAnywhere (Free tier with 512 MiB persistent disk, no card)
1. Upload/clone the repo with `frontend/dist` already built (`cd frontend && npm run build`).
2. Install Python dependencies: `pip install --user -r backend/requirements.txt`.
3. In the Web tab, set your WSGI file to import `application` from `backend/wsgi.py` and set `LAB_RECALL_SECRET_KEY` and `LAB_RECALL_USERS` in your WSGI/environment config.
4. Keep `LAB_RECALL_PROGRESS_DIR` at its default (`backend/data`), which sits on PythonAnywhere's persistent disk.

### Required Environment Variables (`LAB_RECALL_ENV=production`)
- `LAB_RECALL_SECRET_KEY`: random secret for signed session cookies.
- `LAB_RECALL_USERS`: `user1:pass1,user2:pass2` (or JSON map; Werkzeug password hashes like `scrypt:...` / `pbkdf2:...` are also supported).
- `LAB_RECALL_PROGRESS_DIR`: writable persistent directory for `progress-<user>.json` (mount a persistent volume here on Fly.io or Railway, or keep inside the repo dir on PythonAnywhere).
- `LAB_RECALL_HTTPS=1`: enables `Secure` cookies behind HTTPS.
- `LAB_RECALL_DEADLINE`: ISO timestamp for the countdown/pace indicator (default `2026-11-29T23:59:00+05:30`).

## Programs & Validation
Read-only program definitions live in `backend/data/programs.json` with extracted output PNGs in `backend/data/assets/`. Run `python backend/validate_data.py` after any edits to verify syntax, tokenization, self-matching, and image references.
