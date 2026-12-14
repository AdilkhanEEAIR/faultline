// TCP client for the faultd agent.
import net from 'node:net';
import {
  AgentError,
  DEFAULT_AGENT_PORT,
  parseMessage,
  type Agent,
  type AgentMessage,
  type MessageOf,
} from './protocol.ts';

type Listener = (msg: AgentMessage) => void;

/**
 * Shared request/wait plumbing on top of a message stream. Subclasses deliver
 * incoming messages through `dispatch` and implement `sendLine`.
 */
export abstract class AgentBase implements Agent {
  private readonly listeners = new Set<Listener>();
  private closedReason: Error | null = null;
  private readonly closeWaiters = new Set<(err: Error) => void>();

  protected abstract sendLine(line: string): void;
  abstract close(): void;

  protected dispatch(msg: AgentMessage): void {
    for (const listener of [...this.listeners]) {
      listener(msg);
    }
  }

  /** Fails every pending and future wait: the connection is gone. */
  protected markClosed(reason: Error): void {
    if (this.closedReason === null) {
      this.closedReason = reason;
      for (const waiter of [...this.closeWaiters]) {
        waiter(reason);
      }
    }
  }

  onMessage(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  waitFor<M extends AgentMessage>(
    accept: (msg: AgentMessage) => msg is M,
    timeoutMs: number,
  ): Promise<M> {
    return this.waitInternal(accept, timeoutMs, 'timed out waiting for the agent');
  }

  async request<T extends AgentMessage['type']>(
    line: string,
    type: T,
    timeoutMs = 5000,
  ): Promise<MessageOf<T>> {
    const cmd = line.split(' ', 1)[0] ?? '';
    // Subscribe before sending so that a fast reply cannot be missed.
    const reply = this.waitInternal(
      (msg): msg is AgentMessage =>
        msg.type === type || (msg.type === 'error' && (msg.cmd === cmd || msg.cmd === '')),
      timeoutMs,
      `no reply to ${cmd} within ${timeoutMs} ms`,
    );
    this.sendLine(line);
    const msg = await reply;
    if (msg.type === 'error' && type !== 'error') {
      throw new AgentError(msg.cmd, msg.message);
    }
    return msg as MessageOf<T>;
  }

  private waitInternal<M extends AgentMessage>(
    accept: (msg: AgentMessage) => msg is M,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<M> {
    return new Promise<M>((resolve, reject) => {
      if (this.closedReason !== null) {
        reject(this.closedReason);
        return;
      }
      const cleanup = (): void => {
        clearTimeout(timer);
        unsubscribe();
        this.closeWaiters.delete(onClose);
      };
      const onClose = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const unsubscribe = this.onMessage((msg) => {
        if (accept(msg)) {
          cleanup();
          resolve(msg);
        }
      });
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      this.closeWaiters.add(onClose);
    });
  }
}

/** Connection to a faultd agent on a QNX target. */
export class AgentClient extends AgentBase {
  private readonly socket: net.Socket;
  private pending = '';

  private constructor(socket: net.Socket) {
    super();
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.on('data', (chunk: string) => {
      this.pending += chunk;
      let newline: number;
      while ((newline = this.pending.indexOf('\n')) !== -1) {
        const msg = parseMessage(this.pending.slice(0, newline));
        this.pending = this.pending.slice(newline + 1);
        if (msg !== null) {
          this.dispatch(msg);
        }
      }
    });
    socket.on('error', (err) => this.markClosed(new Error(`agent connection failed: ${err.message}`)));
    socket.on('close', () => this.markClosed(new Error('agent connection closed')));
  }

  static connect(host: string, port = DEFAULT_AGENT_PORT, timeoutMs = 5000): Promise<AgentClient> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`cannot reach the agent at ${host}:${port} (timeout after ${timeoutMs} ms)`));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        resolve(new AgentClient(socket));
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`cannot reach the agent at ${host}:${port}: ${err.message}`));
      });
    });
  }

  protected sendLine(line: string): void {
    this.socket.write(`${line}\n`);
  }

  close(): void {
    this.socket.end();
  }
}
