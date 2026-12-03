import type { LarkChannel } from '@larksuite/channel';
import { ArtifactBroker } from './artifact-broker';
import type { ArtifactRelaySource } from '../agent/artifact-relay';

export class ArtifactLifecycle {
  private broker?: ArtifactBroker;
  private readonly leases = new Set<symbol>();
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly socketPath: string, private readonly statePath?: string) {}

  async acquire(
    channel: LarkChannel,
    allow: (root: string) => Promise<boolean>,
    sources: ((socketPath: string, scopes: ReadonlySet<string>) => Promise<ArtifactRelaySource[]>) | undefined,
    account: string,
  ): Promise<{ broker: ArtifactBroker; commit(): Promise<void>; release(): Promise<void> }> {
    const token = Symbol();
    const broker = await this.serialize(async () => {
      if (!this.broker) {
        const created = new ArtifactBroker(this.socketPath, channel, allow, this.statePath, sources, account);
        try { await created.start(); }
        catch (error) { await created.close(); throw error; }
        this.broker = created;
      }
      this.leases.add(token);
      return this.broker;
    });
    return {
      broker,
      commit: () => this.serialize(async () => {
        if (!this.leases.has(token)) throw new Error('附件连接准备已取消');
        await broker.adoptChannel(channel, allow, sources, account);
      }),
      release: () => this.serialize(async () => {
        if (!this.leases.delete(token) || this.leases.size) return;
        this.broker = undefined;
        await broker.close();
      }),
    };
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.pending.then(action);
    this.pending = operation.then(() => {}, () => {});
    return operation;
  }
}
