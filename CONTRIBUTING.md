# Contributing

You need Node 22.18 or newer. There is nothing to install.

```sh
npm test       # offline, no credentials
npm run demo   # dashboard on http://127.0.0.1:4319 with the offline mock model
```

Before you open a pull request:

- Add a test for new behaviour. Tests must not touch the network.
- Keep runtime dependencies at zero.
- Any tool that can spend money must go through the gate in `src/core/money.ts`.

For anything larger than a bug fix, open an issue first. Unfinished work is listed under "Known limits and TODO" in the README.
