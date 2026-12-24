# AI Clip Generator MCP server

Create short clips from a public video link or a local video, update captions and download the results from an MCP client. The npm package runs over stdio and requires Node.js 22 or later.

## Connect your client

Create an API key in [Settings → API keys](https://aiclipgenerator.app/settings/api-keys). API access requires a purchase or administrator access. Store the key in your client's secret manager and pass it to the server as `AICLIPGENERATOR_API_KEY`. Keep credentials out of prompts, project files and source control.

For clients that inherit the environment, use this configuration.

```json
{
  "mcpServers": {
    "aiclipgenerator": {
      "command": "npx",
      "args": ["-y", "@aiclipgenerator/mcp-server"]
    }
  }
}
```

Clients that manage environment variables separately must set `AICLIPGENERATOR_API_KEY` in the server's environment. The default endpoint is `https://aiclipgenerator.app/api/mcp`. Set `AICLIPGENERATOR_MCP_URL` only for a trusted deployment. That endpoint receives your key.

For public links and finalized uploads, clients can also connect directly over Streamable HTTP using `Authorization: Bearer <API_KEY>` or `X-API-Key: <API_KEY>`. Local paths require the stdio package.

## Create and retrieve clips

Use `get_capabilities` for the available styles and limits. Check your balance with `get_account_credits`. The service reserves one credit per minute of source video, rounded up, after checking the duration. Charges are reconciled against the actual duration. Failed and cancelled projects are refunded.

Call `create_clip_project` with one of `source_url`, `video_path` or `upload_id`. Public links can point to supported posts on YouTube, TikTok, Instagram, Facebook, X, Pinterest, RuTube or Likee. This example uses local files.

```json
{
  "video_path": "/path/to/interview.mp4",
  "subtitle_path": "/path/to/interview.srt",
  "aspect_ratio": "9:16",
  "captions": true,
  "caption_style": "clean",
  "idempotency_key": "6517763d-b20b-439e-a388-848386349779"
}
```

- Choose an MP4, MOV, MKV, WebM or AVI file up to 2 GiB and two hours. Review local paths before authorizing a tool call. The server sends the selected video to storage in signed parts. Storage receives no API key.
- Provide a UTF-8 SRT file up to 2 MiB using `subtitle_path`, or use `subtitle_srt` with an optional `subtitle_name` ending in `.srt`.
- Choose `9:16` (default), `16:9` or `auto`. Captions are enabled by default. Styles include `auto` (default), `clean`, `bold`, `box`, `accent` and `highlight`.
- Generate a fresh UUID for each new submission. Reuse it with the same input and settings to resume an interrupted transfer or retry a submission. A finalized multipart upload can be retrieved by its `upload_id` without a second charge.
- By default the tool returns a project ID immediately after submission. Set `wait` to `true` to wait up to `wait_timeout_seconds` (0–55 seconds, default 45). Allow enough time in your client for large transfers.

Call `get_clip_project` with `project_id` every 15 seconds while processing. Completed and partially completed projects include video links and available cover links. Anyone with a signed link can download that file for one hour while the media remains available. Keep links private and retrieve the project again for fresh links.

Use `list_clip_projects` to retrieve recent projects and charges (1–20 results, default 10). Use `update_clip_captions` with `project_id`, `clip_id`, `enabled` and an optional `caption_style`. Check the clip's caption status with `get_clip_project` before downloading the updated render.

## Development

Install dependencies with `npm install`. Run `npm test` to compile and exercise the proxy, or `npm run build` to produce the stdio entry point in `dist/index.js`.

Released under the MIT License.
