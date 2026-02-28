/**
 * NanoClaw Agent Runner — GitHub Copilot SDK
 * Runs inside a container, receives config via stdin, outputs result to stdout
 *
 * Input protocol:
 *   Stdin: Full ContainerInput JSON (read until EOF)
 *   IPC:   Follow-up messages written as JSON files to /workspace/ipc/input/
 *          Files: {type:"message", text:"..."}.json — polled and consumed
 *          Sentinel: /workspace/ipc/input/_close — signals session end
 *
 * Stdout protocol:
 *   Each result is wrapped in OUTPUT_START_MARKER / OUTPUT_END_MARKER pairs.
 *   Multiple results may be emitted (one per assistant message).
 *   Final marker after loop ends signals completion.
 */

import fs from 'fs';
import path from 'path';
import { CopilotClient, approveAll } from '@github/copilot-sdk';
import { fileURLToPath } from 'url';

interface ContainerInput {
  prompt: string;
  sessionId?: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
  assistantName?: string;
  secrets?: Record<string, string>;
}

interface ContainerOutput {
  status: 'success' | 'error';
  result: string | null;
  newSessionId?: string;
  error?: string;
}

const IPC_INPUT_DIR = '/workspace/ipc/input';
const IPC_INPUT_CLOSE_SENTINEL = path.join(IPC_INPUT_DIR, '_close');
const IPC_POLL_MS = 500;

// Secrets to strip from Bash tool subprocess environments
const SECRET_ENV_VARS = ['GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN'];

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

function writeOutput(output: ContainerOutput): void {
  console.log(OUTPUT_START_MARKER);
  console.log(JSON.stringify(output));
  console.log(OUTPUT_END_MARKER);
}

function log(message: string): void {
  console.error(`[agent-runner] ${message}`);
}

/**
 * Build a system message from group memory, global memory, and skills.
 */
function buildSystemMessage(input: ContainerInput): string | undefined {
  const parts: string[] = [];

  if (input.assistantName) {
    parts.push(`Your name is ${input.assistantName}. You are an assistant in a messaging group chat.`);
    parts.push('Users interact with you by sending messages. Respond helpfully and concisely.');
    parts.push('Use the nanoclaw MCP tools (send_message, schedule_task, etc.) to interact with the messaging system.');
  }

  // Group memory (CLAUDE.md / COPILOT.md in the group workspace)
  for (const name of ['CLAUDE.md', 'COPILOT.md']) {
    const memPath = `/workspace/group/${name}`;
    if (fs.existsSync(memPath)) {
      parts.push(`\n--- Group Memory (${name}) ---`);
      parts.push(fs.readFileSync(memPath, 'utf-8'));
      break; // Use first found
    }
  }

  // Global memory (for non-main groups)
  if (!input.isMain) {
    for (const name of ['CLAUDE.md', 'COPILOT.md']) {
      const globalPath = `/workspace/global/${name}`;
      if (fs.existsSync(globalPath)) {
        parts.push(`\n--- Global Memory (${name}) ---`);
        parts.push(fs.readFileSync(globalPath, 'utf-8'));
        break;
      }
    }
  }

  // Load skills from the session config directory
  const skillsDirs = ['/home/node/.copilot/skills', '/home/node/.claude/skills'];
  for (const skillsDir of skillsDirs) {
    if (!fs.existsSync(skillsDir)) continue;
    for (const dir of fs.readdirSync(skillsDir)) {
      const dirPath = path.join(skillsDir, dir);
      if (!fs.statSync(dirPath).isDirectory()) continue;
      for (const file of fs.readdirSync(dirPath)) {
        if (!file.endsWith('.md')) continue;
        parts.push(`\n--- Skill: ${dir}/${file} ---`);
        parts.push(fs.readFileSync(path.join(dirPath, file), 'utf-8'));
      }
    }
  }

  return parts.length > 0 ? parts.join('\n') : undefined;
}

/**
 * Check for _close sentinel.
 */
function shouldClose(): boolean {
  if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
    try { fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL); } catch { /* ignore */ }
    return true;
  }
  return false;
}

/**
 * Drain all pending IPC input messages.
 */
function drainIpcInput(): string[] {
  try {
    fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });
    const files = fs.readdirSync(IPC_INPUT_DIR)
      .filter(f => f.endsWith('.json'))
      .sort();

    const messages: string[] = [];
    for (const file of files) {
      const filePath = path.join(IPC_INPUT_DIR, file);
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        fs.unlinkSync(filePath);
        if (data.type === 'message' && data.text) {
          messages.push(data.text);
        }
      } catch (err) {
        log(`Failed to process input file ${file}: ${err instanceof Error ? err.message : String(err)}`);
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
    }
    return messages;
  } catch (err) {
    log(`IPC drain error: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Wait for a new IPC message or _close sentinel.
 */
function waitForIpcMessage(): Promise<string | null> {
  return new Promise((resolve) => {
    const poll = () => {
      if (shouldClose()) {
        resolve(null);
        return;
      }
      const messages = drainIpcInput();
      if (messages.length > 0) {
        resolve(messages.join('\n'));
        return;
      }
      setTimeout(poll, IPC_POLL_MS);
    };
    poll();
  });
}

async function main(): Promise<void> {
  let containerInput: ContainerInput;

  try {
    const stdinData = await readStdin();
    containerInput = JSON.parse(stdinData);
    try { fs.unlinkSync('/tmp/input.json'); } catch { /* may not exist */ }
    log(`Received input for group: ${containerInput.groupFolder}`);
  } catch (err) {
    writeOutput({
      status: 'error',
      result: null,
      error: `Failed to parse input: ${err instanceof Error ? err.message : String(err)}`
    });
    process.exit(1);
  }

  // Extract GitHub token from secrets (never touch process.env)
  const githubToken = containerInput.secrets?.GITHUB_TOKEN
    || containerInput.secrets?.COPILOT_GITHUB_TOKEN
    || containerInput.secrets?.GH_TOKEN;
  // Remove secrets from input so they don't appear in logs
  delete containerInput.secrets;

  if (!githubToken) {
    log('WARNING: No GITHUB_TOKEN found in secrets — Copilot may fall back to stored credentials');
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerPath = path.join(__dirname, 'ipc-mcp-stdio.js');
  const model = process.env.COPILOT_MODEL || 'claude-sonnet-4';

  fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });
  // Clean up stale _close sentinel from previous container runs
  try { fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL); } catch { /* ignore */ }

  // Build system message from group memory and skills
  const systemMessage = buildSystemMessage(containerInput);

  // Create the Copilot client
  const clientOptions: Record<string, unknown> = {
    logLevel: 'warning',
    useLoggedInUser: !githubToken,
  };
  if (githubToken) {
    clientOptions.githubToken = githubToken;
  }
  const client = new CopilotClient(clientOptions as ConstructorParameters<typeof CopilotClient>[0]);

  // Session configuration shared between create and resume
  const sessionConfig = {
    model,
    systemMessage: systemMessage ? { content: systemMessage } : undefined,
    mcpServers: {
      nanoclaw: {
        type: 'local' as const,
        command: 'node',
        args: [mcpServerPath],
        env: {
          NANOCLAW_CHAT_JID: containerInput.chatJid,
          NANOCLAW_GROUP_FOLDER: containerInput.groupFolder,
          NANOCLAW_IS_MAIN: containerInput.isMain ? '1' : '0',
        },
        tools: ['*'],
      },
    },
    onPermissionRequest: approveAll,
    hooks: {
      onPreToolUse: async (input: { toolName: string; toolArgs: unknown }) => {
        // Strip secret env vars from Bash commands
        if (input.toolName === 'Bash') {
          const args = input.toolArgs as Record<string, unknown> | undefined;
          const command = args?.command;
          if (typeof command === 'string') {
            const unsetPrefix = `unset ${SECRET_ENV_VARS.join(' ')} 2>/dev/null; `;
            return {
              permissionDecision: 'allow' as const,
              modifiedArgs: { ...args, command: unsetPrefix + command },
            };
          }
        }
        return { permissionDecision: 'allow' as const };
      },
    },
  };

  let sessionId = containerInput.sessionId;
  let session;

  try {
    if (sessionId) {
      log(`Resuming session: ${sessionId}`);
      session = await client.resumeSession(sessionId, sessionConfig);
    } else {
      log(`Creating new session (model: ${model})`);
      session = await client.createSession(sessionConfig);
    }
    sessionId = session.sessionId;
    log(`Session ready: ${sessionId}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Failed to create session: ${msg}`);
    writeOutput({ status: 'error', result: null, error: `Session creation failed: ${msg}` });
    try { await client.stop(); } catch { /* ignore */ }
    process.exit(1);
  }

  const newSessionId = sessionId;

  // Set up event handlers for streaming output
  session.on('assistant.message', (event: { data?: { content?: string } }) => {
    const content = event.data?.content;
    if (content) {
      // Strip <internal>...</internal> blocks — agent uses these for internal reasoning
      const text = content.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
      if (text) {
        log(`Assistant message: ${text.slice(0, 200)}`);
        writeOutput({ status: 'success', result: text, newSessionId });
      }
    }
  });

  session.on('session.error', (event: { data?: { message?: string } }) => {
    log(`Session error: ${event.data?.message || 'unknown'}`);
    writeOutput({ status: 'error', result: null, newSessionId, error: event.data?.message });
  });

  // Build initial prompt
  let prompt = containerInput.prompt;
  if (containerInput.isScheduledTask) {
    prompt = `[SCHEDULED TASK - The following message was sent automatically and is not coming directly from the user or group.]\n\n${prompt}`;
  }
  const pending = drainIpcInput();
  if (pending.length > 0) {
    log(`Draining ${pending.length} pending IPC messages into initial prompt`);
    prompt += '\n' + pending.join('\n');
  }

  // Query loop: send prompt → wait for idle → wait for IPC message → repeat
  try {
    while (true) {
      log(`Sending prompt (${prompt.length} chars, session: ${sessionId})...`);

      // sendAndWait blocks until the session is idle; events fire during execution
      const response = await session.sendAndWait({ prompt });

      // Log final response if events didn't capture it
      if (response?.data?.content) {
        log(`Final response received (${response.data.content.length} chars)`);
      }

      // Check for _close after query completes
      if (shouldClose()) {
        log('Close sentinel detected after query, exiting');
        break;
      }

      // Emit session update so host can track it (keeps hard timeout alive)
      writeOutput({ status: 'success', result: null, newSessionId });

      log('Query ended, waiting for next IPC message...');

      // Wait for the next message or _close sentinel
      const nextMessage = await waitForIpcMessage();
      if (nextMessage === null) {
        log('Close sentinel received, exiting');
        break;
      }

      log(`Got new message (${nextMessage.length} chars), continuing session`);
      prompt = nextMessage;
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log(`Agent error: ${errorMessage}`);
    writeOutput({
      status: 'error',
      result: null,
      newSessionId: sessionId,
      error: errorMessage
    });
  }

  // Clean up
  try {
    await session.destroy();
    await client.stop();
  } catch (err) {
    log(`Cleanup error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

main();
