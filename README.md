# AI Text Backend

Production-ready Node.js backend for fixing and improving text using OpenRouter API.

There is no hosted demo: the service needs an OpenRouter API key, so run it locally with the environment variables below.

## Features

- ✅ Fix grammar, spelling, and punctuation
- ✅ Improve text quality while maintaining original meaning
- ✅ Support for multiple tones: professional, friendly, casual, formal
- ✅ Input validation and error handling
- ✅ Health check endpoint
- ✅ CORS enabled for cross-origin requests

## Tech Stack

- Node.js (v18+)
- Express.js
- ES Modules
- OpenRouter API
- axios (for HTTP requests)
- dotenv
- cors

## Installation

1. Install dependencies:
```bash
npm install
```

2. Create a `.env` file in the root directory:
```env
PORT=3000
NODE_ENV=development
# Provider: set GEMINI_API_KEY to use Google Gemini (free tier), or OPENROUTER_API_KEY for OpenRouter.
GEMINI_API_KEY=your_gemini_api_key_here
OPENROUTER_API_KEY=your_openrouter_api_key_here
# Required in production: clients must send it as the X-API-Key header (/health stays open).
# Leave it unset only for local development.
API_SECRET=a_long_random_string
# Optional overrides
# AI_PROVIDER=gemini|openrouter        (default: gemini when GEMINI_API_KEY is set)
# GEMINI_MODEL=gemini-3.5-flash-lite
# GEMINI_FALLBACK_MODELS=model-a,model-b  (tried in order when the main model is overloaded / rate limited)
# GEMINI_ATTEMPTS_PER_MODEL=2           GEMINI_TOTAL_BUDGET_MS=55000
# GEMINI_TEXT_TIMEOUT_MS=15000          GEMINI_IMAGE_TIMEOUT_MS=40000
# GEMINI_ALLOWED_MODELS=model-x          (extra models clients may pick per request; the ones above are always allowed)
# fix-text falls back to OpenRouter when Gemini stays unavailable and OPENROUTER_API_KEY is set.
# OPENROUTER_MODEL=anthropic/claude-haiku-5.5
# RATE_LIMIT_PER_MINUTE=30               (requests per client per minute on /api; 0 = off)

# Optional: For tracking (used in API headers)
APP_URL=http://localhost:3000
APP_NAME=AI Text Backend
```

   Get a Gemini API key from Google AI Studio (https://aistudio.google.com/apikey) or an OpenRouter key from https://openrouter.ai/keys

3. Start the development server:
```bash
npm run dev
```

4. Start the production server:
```bash
npm start
```

5. Run the tests (no keys or network needed: Gemini and OpenRouter are faked):
```bash
npm test
```
They cover the API key, validation, quick actions, per-request models, retries, model fallbacks,
timeouts, the OpenRouter fallback, the glossary, custom instructions, explanations, line layout, the rate
limit and every endpoint (fix, translate, reply, summarize). GitHub Actions runs them on every pull request
(`.github/workflows/test.yml`).

## API Endpoints

### Health Check
```
GET /health
```

Response:
```json
{
  "status": "ok",
  "timestamp": "2024-01-01T00:00:00.000Z",
  "uptime": 123.456
}
```

All `/api/*` endpoints need the header `X-API-Key: <API_SECRET>` when `API_SECRET` is set; otherwise they answer `401`.

Each client (API key + IP) may send `RATE_LIMIT_PER_MINUTE` requests a minute (default 30). Over that the
server answers `429` with `Retry-After` and `X-RateLimit-Scope: server`. The counts are kept in memory, so on
Vercel every running instance counts on its own: it slows a leaked key down, it is not an exact limit.

### Fix Text
```
POST /api/fix-text
```

Request body:
```json
{
  "text": "your text here",
  "tone": "professional",
  "model": "gemini-3.1-flash-lite"
}
```

`model` is optional (Gemini only). It must be one of `allowed` from `GET /api/models`; when it is
overloaded the server falls back to the default model and then `GEMINI_FALLBACK_MODELS`.

Response:
```json
{
  "result": "improved text here",
  "model": "gemini-3.5-flash-lite"
}
```

`model` is the model that actually answered (a fallback, or `openrouter:<model>`, when the picked one was unavailable).

Optional `action` (quick commands; default `fix`):
- `fix` - the normal fix in the chosen tone
- `shorten` - same points, fewer words
- `formal` - more formal and polished (one-off, ignores `tone`)
- `friendlier` - warmer, softer, more polite (one-off, ignores `tone`)
- `arabic` - translate into Arabic, or correct it in Arabic when it already is

More optional fields:
- `keep` - list of words and names never to change (the client's glossary), up to 100, each up to 60 characters
- `instruction` - your own quick action, e.g. `"Turn it into a git commit message"` (up to 500 characters); used instead of `action`
- `explain: true` - also return `notes`: up to 5 short lines on the mistakes that were fixed, in `explainLanguage` (default `English`)

Line breaks and blank lines of the draft are kept: when the model keeps the same lines but drops the blank
lines between them, the server puts them back.

**Tone options:**
- `professional` (default) - Formal, business-appropriate
- `friendly` - Warm, approachable, conversational
- `casual` - Relaxed, informal
- `formal` - Very formal, academic, precise

**Limitations:**
- Maximum text length: 2000 characters
- Maximum tokens: 1000

### Models
```
GET /api/models
```

Response:
```json
{
  "provider": "gemini",
  "text": "gemini-3.5-flash-lite",
  "image": "gemini-3.5-flash-lite",
  "fallbacks": ["gemini-3.1-flash-lite", "gemini-3.8-flash"],
  "allowed": ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"]
}
```

`POST /api/translate-image` takes the same optional `model` field and also answers with the `model` that answered.

### Translate Text
```
POST /api/translate-text
```

Request body (`targetLanguage` defaults to `Arabic`; `model` and `keep` are optional, as above):
```json
{ "text": "Good morning, the build is ready", "targetLanguage": "Arabic" }
```

Response:
```json
{ "translation": "...", "model": "gemini-3.5-flash-lite" }
```

For text the user is reading (selected anywhere on screen). Maximum 4000 characters.

### Suggest a Reply
```
POST /api/suggest-reply
```

Drafts a reply to a message you received (selected in a chat or email).
```json
{ "text": "Can you check the build today?", "tone": "friendly", "language": "English", "hint": "yes, after lunch" }
```
`tone` (default `professional`), `language` (default `English`), `hint` (what you want to say, up to 300
characters), `model` and `keep` are optional. The model leaves `[placeholders]` instead of inventing dates,
numbers or decisions. Maximum 4000 characters.

Response: `{ "reply": "...", "model": "..." }`

### Summarize
```
POST /api/summarize
```

Up to 6 bullet points: the main point, decisions, requests and action items, open questions.
```json
{ "text": "long thread or email", "language": "Arabic" }
```
`language` defaults to `Arabic`; `model` and `keep` are optional. Maximum 12000 characters.

Response: `{ "summary": "- ...\n- ...", "model": "..." }`

## Error Handling

The API returns appropriate HTTP status codes:

- `400` - Bad Request (validation errors)
- `401` - Unauthorized (invalid API key)
- `402` - Payment Required (quota exceeded)
- `429` - Too Many Requests (rate limit exceeded)
- `500` - Internal Server Error
- `503` - Service Unavailable (OpenRouter service down)

Error response format:
```json
{
  "error": "Error",
  "message": "Error description"
}
```

## Project Structure

```
src/
├── app.js                 # Express app setup
├── config/
│   └── openrouter.config.js  # OpenRouter client configuration
├── routes/
│   └── text.route.js     # Text routes
├── services/
│   └── text.service.js   # Text processing service
└── middlewares/
    └── error.middleware.js # Error handling middleware
```

## Security

- OpenRouter API key is stored in environment variables (never commit `.env` to version control)
- Input validation prevents malicious payloads
- Maximum text length limit prevents abuse
- CORS enabled for cross-origin requests

## Model Configuration

- Gemini (used when `GEMINI_API_KEY` is set): `gemini-3.5-flash-lite` with minimal thinking. Override with `GEMINI_MODEL`. On the free tier Google may use the submitted text to improve its products.
- OpenRouter: `anthropic/claude-haiku-5.5`. Override with `OPENROUTER_MODEL`.
- Force one with `AI_PROVIDER=gemini` or `AI_PROVIDER=openrouter`.

## License

ISC
