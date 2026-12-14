/** Um assinante de eventos: um WebSocket autenticado de um dispositivo. */
export interface Subscriber {
  workspaceId: string;
  deviceId: string;
  /** Há eventos novos no banco: buscar a partir do próprio cursor. */
  wake(): void;
  /** Fecha o canal com o código e o motivo dados. */
  close(code: number, reason: string): void;
}

/**
 * Distribuição em memória (o bots-server roda numa instância só). O Postgres continua sendo a fonte: o hub só
 * avisa que há eventos confirmados e encerra os canais de um dispositivo revogado.
 */
export class RealtimeHub {
  private readonly byWorkspace = new Map<string, Set<Subscriber>>();
  private readonly byDevice = new Map<string, Set<Subscriber>>();

  attach(subscriber: Subscriber): () => void {
    add(this.byWorkspace, subscriber.workspaceId, subscriber);
    add(this.byDevice, subscriber.deviceId, subscriber);
    return () => {
      remove(this.byWorkspace, subscriber.workspaceId, subscriber);
      remove(this.byDevice, subscriber.deviceId, subscriber);
    };
  }

  /** Avisa os assinantes do workspace depois de um commit com eventos. */
  notify(workspaceId: string): void {
    for (const subscriber of [...(this.byWorkspace.get(workspaceId) ?? [])]) subscriber.wake();
  }

  /** Fecha na hora todos os canais abertos de um dispositivo. Retorna quantos fechou. */
  closeDevice(deviceId: string, code: number, reason: string): number {
    const subscribers = [...(this.byDevice.get(deviceId) ?? [])];
    for (const subscriber of subscribers) subscriber.close(code, reason);
    return subscribers.length;
  }

  /** Canais abertos de um dispositivo (para testes e diagnóstico). */
  count(deviceId?: string): number {
    if (deviceId !== undefined) return this.byDevice.get(deviceId)?.size ?? 0;
    let total = 0;
    for (const set of this.byDevice.values()) total += set.size;
    return total;
  }
}

function add(map: Map<string, Set<Subscriber>>, key: string, subscriber: Subscriber): void {
  const set = map.get(key) ?? new Set();
  set.add(subscriber);
  map.set(key, set);
}

function remove(map: Map<string, Set<Subscriber>>, key: string, subscriber: Subscriber): void {
  const set = map.get(key);
  if (set === undefined) return;
  set.delete(subscriber);
  if (set.size === 0) map.delete(key);
}
