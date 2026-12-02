# Flow

A task manager with a kanban board, private accounts and a chat assistant that can manage your tasks for you.

- **Plain stack:** HTML, CSS and JavaScript in the browser, Node.js on the server.
- **No dependencies:** nothing to `npm install`. The server uses only what ships with Node.
- **Private by design:** every account has its own tasks, and the server never returns anyone else's.

## Run it

You need **Node.js 18 or newer** (check with `node --version`).

```bash
cd flow-app
cp .env.example .env      # then open .env and add your API key (see below)
npm start
```

Open **http://localhost:3000**, choose **Create an account**, and you're in.

Without an API key everything works except the chat assistant, which will tell you it isn't set up.

### Turn on the assistant

1. Create an API key in the [Claude Console](https://console.anthropic.com) (Settings → API keys).
2. Put it in `.env`: `ANTHROPIC_API_KEY=sk-ant-...`
3. Restart with `npm start`.

The key lives only on the server and is never sent to the browser. Each assistant message is a paid API call on the account that owns the key, so keep an eye on usage. The default limit is 20 messages per user per minute.

## What's in the app

| Area | What it does |
| --- | --- |
| Tasks | Title, description, due date, priority (low / medium / high), status (to do / in progress / done). Edit, delete, or move a task along with one click. |
| Board | Three kanban columns: To Do, In Progress, Done. |
| Filters and sorting | Filter by priority, status and due date (overdue, today, next 7 days, none). Sort by due date or priority. |
| Dashboard | Total, in progress, overdue and completed counts plus a completion bar. It updates the moment anything changes. |
| Accounts | Sign up and log in. Sessions last 7 days and end on the server when you log out. |
| Assistant | The chat bubble at the bottom right. Ask questions about your list, or ask it to add, change, complete or delete tasks. |

### How the assistant behaves

- It sees your current task list on every message, so it can answer questions like "what's overdue?" or "what should I do next?".
- It can suggest related tasks, but it only proposes adding them when you say so.
- **It never changes anything on its own.** Every change it proposes appears as a card with a checkbox per change. Nothing happens until you press **Apply**, and you can untick the ones you don't want.
- It replies in plain, friendly language and asks when something is unclear.

## Settings (`.env`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `127.0.0.1` | `127.0.0.1` means this computer only. Use `0.0.0.0` on a server |
| `ANTHROPIC_API_KEY` | empty | Turns the assistant on |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | Model the assistant uses |
| `ALLOW_SIGNUP` | `true` | Set to `false` to stop new accounts |
| `DATA_FILE` | `./data/db.json` | Where accounts and tasks are stored |
| `COOKIE_SECURE` | `false` | Set to `true` when served over HTTPS |
| `TRUST_PROXY` | `false` | Set to `true` only behind a reverse proxy you control |

Write values without quotes, and put comments on their own lines.

## How privacy is enforced

- Passwords are hashed with scrypt and a random salt. The plain password is never stored.
- Logging in creates a random session token held in an `HttpOnly`, `SameSite=Strict` cookie. The server stores only a hash of it.
- Every task lookup includes the logged-in user's id, so another user's task id simply comes back as "not found".
- The assistant's view of your tasks is built on the server from your account, never from anything the browser sends. Changes it proposes are re-checked against your account before they are applied.
- Failed log-ins are rate limited, cross-site requests are refused, and the page is served with a strict Content-Security-Policy.

The automated tests (`npm test`) cover these, including a check that one user's task titles never appear in what is sent to the assistant for another user.

## Files

```
flow-app/
├── server.js          Server: accounts, sessions, tasks API, assistant, static files
├── public/
│   ├── index.html     Page structure
│   ├── styles.css     Styling
│   └── app.js         Browser code: board, dashboard, filters, chat
├── test/api.test.js   Automated tests (npm test)
├── .env.example       Settings template
└── data/              Created on first run: db.json holds accounts and tasks
```

## Putting it on a server

1. Serve it over **HTTPS** (a reverse proxy such as Caddy or nginx, or your host's built-in HTTPS). Then set `COOKIE_SECURE=true`, and `TRUST_PROXY=true` if a proxy sits in front.
2. Set `HOST=0.0.0.0` if the process must accept outside connections.
3. Back up the `data/` folder.
4. Run it under something that restarts it (systemd, pm2, Docker, or your host's process manager).

## Limits to know about

- Data is stored in one JSON file and written by a single process. That's fine for a personal or small-team app. Don't run several copies against the same file, and move to a real database (SQLite or Postgres) if you grow past that.
- There's no password reset or email verification. If someone forgets their password, there's no built-in way to recover the account.
- Rate limits are kept in memory and reset when the server restarts.

## Troubleshooting

- **"Port 3000 is already in use"**: set `PORT=3001` in `.env`.
- **The assistant says it isn't set up**: `ANTHROPIC_API_KEY` is empty or you haven't restarted since adding it.
- **"The assistant is not set up correctly on the server"**: the API key was rejected. Check it in the Console.
- **Logged out unexpectedly over HTTPS**: make sure `COOKIE_SECURE=true` and your proxy forwards the `Host` and `X-Forwarded-Proto` headers.
- **"Could not read data/db.json"**: the file is damaged. Restore it from a backup or move it aside. The app won't overwrite it.
