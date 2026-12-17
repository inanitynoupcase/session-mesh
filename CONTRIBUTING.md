# Contributing to session-mesh

Thank you for helping improve `session-mesh`!

## Development Setup

```bash
git clone https://github.com/inanitynoupcase/session-mesh.git
cd session-mesh
npm ci
npm run test:unit
```

To run the full PostgreSQL 17 integration suite locally, export a disposable test database URL and run:

```bash
SESSION_MESH_DATABASE_URL="postgresql://session_mesh:<password>@127.0.0.1:5432/session_mesh" npm test
```

## Guidelines

1. Keep runtime dependencies minimal (`pg` only in `package.json`).
2. Never add self-declared identity spoofing (`--from`) or store credentials/CSRF tokens inside the database or repository.
3. Add or update unit and PG17 integration tests in `tests/unit.test.mjs` and `tests/pg-integration.test.mjs` for every behavioral change.
4. Keep path-safety invariants (`src/fs-safe.mjs`), secret redaction (`src/redactor.mjs`), and `<untrusted ...>` framing intact on all transcript and inbox outputs.
