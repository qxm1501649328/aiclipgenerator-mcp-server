#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { InputError, checkedUrl, localTool, prepareProject } from './proxy.js';

async function main() {
  const key = process.env.AICLIPGENERATOR_API_KEY?.trim();
  if (!key)
    throw new InputError(
      'Set AICLIPGENERATOR_API_KEY to your AI Clip Generator API key.'
    );
  const url = checkedUrl(
    new URL(
      process.env.AICLIPGENERATOR_MCP_URL ||
        'https://aiclipgenerator.app/api/mcp'
    )
  );
  const info = { name: 'aiclipgenerator-mcp-server', version: '0.1.0' };
  const client = new Client(info);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { Authorization: 'Bearer ' + key },
        redirect: 'error',
      },
    })
  );
  const server = new Server(info, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
    const list = await client.listTools(params);
    return { ...list, tools: list.tools.map(localTool) };
  });
  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params }, { signal }) => {
      try {
        const args =
          params.name === 'create_clip_project'
            ? await prepareProject(params.arguments ?? {}, url, key, signal)
            : params.arguments;
        return await client.callTool(
          { ...params, arguments: args },
          undefined,
          { signal, timeout: 130000 }
        );
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                error instanceof InputError
                  ? error.message
                  : 'The request was interrupted. Check your project history before retrying.',
            },
          ],
        };
      }
    }
  );
  server.onclose = () => {
    void client.close();
  };
  await server.connect(
    new StdioServerTransport(process.stdin, process.stdout, {
      maxBufferSize: 14 * 1024 ** 2,
    })
  );
}
main().catch((error) => {
  console.error(
    error instanceof InputError
      ? error.message
      : 'Unable to connect to AI Clip Generator. Check your endpoint and API key.'
  );
  process.exitCode = 1;
});
