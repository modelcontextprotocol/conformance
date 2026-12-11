/**
 * The two synthetic SEP-3371 extensions, shared by the everything-server and
 * the everything-client. Hand-rolled, because the SDK version these examples
 * use has no extension points. An SDK's own fixture uses its public APIs.
 */
export type Payload = Record<string, any>;

export interface Call {
  method: string;
  params: Payload;
  /** The peer's capabilities. */
  peer?: Payload;
  signal?: AbortSignal;
}

export type Handler = (call: Call) => Promise<Payload>;

const TRACE = 'com.example/trace';

export function seeded(payload: Payload): Payload {
  return {
    ...payload,
    _meta: {
      ...payload._meta,
      [TRACE]: [],
      'com.example/keep': { nested: ['value'] },
      'com.example/remove': true
    }
  };
}

export class ExtensionFixture {
  extensions: Payload = {
    'com.example/outer': { level: 1 },
    'com.example/inner': { level: 2 }
  };
  /** Outermost first. */
  layers = ['app', 'outer-1', 'outer-2', 'inner'];
  log: string[] = [];
  events: Payload[] = [];

  peerSettings(peer: Payload | undefined): unknown {
    return peer?.extensions?.['com.example/outer'];
  }

  /** What one layer does to params or a result on the way through. */
  edit(layer: string, original: Payload): Payload {
    if (!original._meta?.[TRACE]) return original;
    const payload = structuredClone(original);
    payload._meta[TRACE].push(layer);
    if (layer === 'outer-2') {
      for (const { _meta } of [payload, ...(payload.content ?? [])]) {
        _meta['com.example/added'] = true;
        delete _meta['com.example/remove'];
      }
      if (payload.text?.startsWith('rewrite')) payload.text += '!';
    }
    return payload;
  }

  async runLayer(layer: string, call: Call, next: Handler): Promise<Payload> {
    if (!call.params._meta?.[TRACE]) return next(call);
    try {
      const params = this.edit(layer, call.params);
      if (layer === 'outer-2') {
        params._meta['com.example/peer'] = this.peerSettings(call.peer);
        if (params.text === 'early') return seeded({ text: 'returned early' });
        if (params.arguments?.text === 'gate')
          return { resultType: 'input_required', requestState: 'gated' };
      }
      const result = await next({ ...call, params });
      if (result.resultType === 'input_required')
        this.log.push(`${layer}:input_required`);
      return this.edit(layer, result);
    } catch (e: any) {
      if (e.code === 3371) this.log.push(`${layer}:error`);
      throw e;
    } finally {
      if (call.method === 'com.example/echo')
        this.log.push(`${layer}:${call.params.text}`);
    }
  }

  /** Run a request through the layers, ending in `handler`. */
  request(call: Call, handler: Handler): Promise<Payload> {
    return this.layers.reduceRight<Handler>(
      (next, layer) => (c) => this.runLayer(layer, c, next),
      handler
    )(call);
  }

  /** Run a notification through the layers. Returns nothing if one drops it. */
  notification(method: string, params: Payload): Payload | undefined {
    for (const layer of this.layers) {
      if (layer === 'outer-2' && params.text === 'suppress') return undefined;
      if (method === 'notifications/progress')
        this.log.push(`${layer}:progress`);
      params = this.edit(layer, params);
    }
    return params;
  }

  takeReport(): Payload {
    return { log: this.log.splice(0), events: this.events.splice(0) };
  }
}
