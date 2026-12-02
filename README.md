# ADG-Manager
<img width="1899" height="969" alt="image" src="https://github.com/user-attachments/assets/8e711a95-c3e5-40fb-bcdb-0b7d1030b389" />

# Build AdGuard Manager locally

This guide builds and runs AdGuard Manager from a local checkout.

## Prerequisites

- [Bun 1.4.0](https://bun.sh/) (the version pinned)

## Get the source and install dependencies

```sh
git clone 
cd adg-manager
bun install --frozen-lockfile
```

## Build and run

Build the frontend and TypeScript project, then start the local server:

```sh
bun run build
bun run start
```

Open <http://127.0.0.1:3001>. The server listens on `127.0.0.1:3001` by default and serves both the app and its API.

Manager authentication is disabled until `CONFIG_WRITE_TOKEN` is set. Before signing in, create a local `.env` file in the project directory with a randomly generated token of at least 32 characters:

```dotenv
CONFIG_WRITE_TOKEN=replace-this-with-a-random-secret-of-at-least-32-characters
```

Enter the token on the app's Settings sign-in screen. The app stores its local configuration in `config.yml` and its query/session data in SQLite files in the project directory; these local files are Git-ignored. To start with an example server configuration, copy `config.example.yml` to `config.yml` and update it locally.

To stop the server, press `Ctrl+C` in the terminal.

## Development mode

For the Vite development UI and Bun API with reload support, run:

```sh
bun run dev
```

Open <http://localhost:5173>. The development UI proxies API requests to `127.0.0.1:3001`. Set `CONFIG_WRITE_TOKEN` in `.env` as above to enable sign-in. `API_PORT` can change the API port; it must not be `5173`.

## Tests and checks

```sh
bun run test
bun run check
bun run lint
```
