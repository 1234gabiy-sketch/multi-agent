# Megazord Multi-Agent

Node.js service with a three-agent workflow:

1. **Chief** converts the request into a compact JSON plan.
2. **Specialist** generates the requested artifact.
3. **Inspector** applies the Banana Rule: accept roughly 70% functional quality; reject only broken or fundamentally incorrect output.

The retry loop is hard-capped at three specialist attempts. After the third attempt, the best non-empty result is returned; if no candidate exists, a simple fallback is returned.

## Run locally

Requires Node.js 20+.

```sh
cp .env.example .env
# Set AI_API_KEY in your local environment; do not commit .env
npm start
```

Open http://localhost:3000. Health endpoint: /healthz.

## Environment

- `AI_API_KEY`: required secret, configured in Render Environment.
- `AI_BASE_URL`: OpenAI-compatible API base URL; defaults to OpenAI.
- `AI_MODEL`: model name; defaults to gpt-4o-mini.
- `PORT`: supplied by Render automatically.

## Deploy on Render

Use the included `render.yaml` Blueprint, or create a Node Web Service from this repository's `main` branch with build command `npm install`, start command `npm start`, and health check `/healthz`. Add `AI_API_KEY` in the Render dashboard. No API key is stored in Git.

The service uses a small in-memory per-IP rate limit. For multi-instance production deployments, move rate limiting to a shared store.
