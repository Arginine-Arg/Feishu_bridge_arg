import { describe, expect, it } from 'vitest';
import {
  describeDshCatalog,
  dshRoutesPatch,
  effortSlot,
  effortSlots,
  highestModelEffortSlot,
  modelEffortSlots,
  resolveDshSelection,
  type DshRoute,
  type DshRouteCatalog,
} from '../../../src/agent/dsh/provider';

function route(id: string, models: DshRoute['models']): DshRoute {
  return {
    id,
    name: id,
    source: 'cc-switch',
    baseURL: 'https://example.test/v1',
    api: 'openai-responses',
    models,
    keyEnv: 'ARG_BRIDGE_DSH_PROVIDER_KEY',
    headerRefs: {},
    env: { ARG_BRIDGE_DSH_PROVIDER_KEY: 'secret-value' },
    thirdParty: true,
  };
}

function catalog(routes: DshRoute[], selectedModel: string): DshRouteCatalog {
  return {
    provider: {
      id: 'cc', name: 'cc', baseURL: 'https://example.test/v1', api: 'openai-responses',
      model: selectedModel, models: [selectedModel], contextWindow: null,
      route: routes[0]!.id, keyEnv: 'ARG_BRIDGE_DSH_PROVIDER_KEY', headerRefs: {},
      env: { ARG_BRIDGE_DSH_PROVIDER_KEY: 'secret-value' }, thirdParty: true,
    },
    routes,
    selected: { routeId: routes[0]!.id, model: selectedModel },
    notices: [],
  };
}

describe('DeepSeekRuntime reasoning levels', () => {
  it('maps a provider level onto the slot that can express it', () => {
    expect(effortSlot('ultra')).toBe('max');
    expect(effortSlot('None')).toBe('off');
    expect(effortSlot('unknown-level')).toBeUndefined();
  });

  it('keeps the higher level when two land on the same slot', () => {
    expect(effortSlots(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])).toEqual({
      low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'ultra',
    });
  });

  it('declares nothing for a model whose only level is off', () => {
    // DeepSeekRuntime rejects a route whose model offers no level beyond off,
    // so such a model must reach the patch without any declaration.
    expect(effortSlots(['none'])).toBeUndefined();
    expect(effortSlots(['off', 'none'])).toBeUndefined();
    expect(effortSlots([])).toBeUndefined();
  });

  it('reports the highest slot a model offers', () => {
    const gateway = route('magpie', [{ id: 'm', efforts: { low: 'low', high: 'high', max: 'ultra' } }]);
    expect(modelEffortSlots(gateway, 'm')).toEqual(['low', 'high', 'max']);
    expect(highestModelEffortSlot(gateway, 'm')).toBe('max');
    expect(highestModelEffortSlot(gateway, 'missing')).toBeUndefined();
  });
});

/**
 * Evaluate the patch's provider expression the way Cordis does at boot, with
 * a fake process. This proves the emitted JavaScript is valid and that it
 * resolves credentials by environment variable name.
 */
function evaluatePatch(patch: string, env: Record<string, string> = { ARG_BRIDGE_DSH_PROVIDER_KEY: 'secret-value' }): {
  providers: Record<string, { api: string; baseURL: string; apiKeyEnv: string; models: Array<{ id: string; reasoningEfforts?: Record<string, string> }>; headers?: Record<string, string> }>;
} {
  const line = patch.split('\n').find(item => item.includes('config: !!js '));
  if (!line) throw new Error('patch has no provider expression');
  const expression = JSON.parse(line.slice(line.indexOf('!!js ') + 5)) as string;
  return new Function('process', `return ${expression}`)({ env }) as ReturnType<typeof evaluatePatch>;
}

describe('DeepSeekRuntime route patch', () => {
  it('carries environment variable names only, never a secret value', () => {
    const patch = dshRoutesPatch([route('cc', [{ id: 'm' }])], { routeId: 'cc', model: 'm' });
    expect(patch).not.toContain('secret-value');
    const providers = evaluatePatch(patch).providers;
    expect(providers.cc!.apiKeyEnv).toBe('ARG_BRIDGE_DSH_PROVIDER_KEY');
  });

  it('resolves a credential-bearing header from the environment', () => {
    const withHeader: DshRoute = {
      ...route('cc', [{ id: 'm' }]),
      headerRefs: { 'X-Api-Key': 'ARG_BRIDGE_DSH_SECRET_HEADER_0' },
      env: { ARG_BRIDGE_DSH_PROVIDER_KEY: 'secret-value', ARG_BRIDGE_DSH_SECRET_HEADER_0: 'header-value' },
    };
    const patch = dshRoutesPatch([withHeader], { routeId: 'cc', model: 'm' });
    expect(patch).not.toContain('header-value');
    const providers = evaluatePatch(patch, {
      ARG_BRIDGE_DSH_PROVIDER_KEY: 'secret-value',
      ARG_BRIDGE_DSH_SECRET_HEADER_0: 'header-value',
    }).providers;
    expect(providers.cc!.headers).toEqual({ 'X-Api-Key': 'header-value' });
  });

  it('keeps a previously used model selectable on its own route', () => {
    const providers = evaluatePatch(dshRoutesPatch(
      [route('cc', [{ id: 'm' }]), route('magpie', [{ id: 'n' }])],
      { routeId: 'magpie', model: 'n' },
      { routeId: 'cc', model: 'm' },
    )).providers;
    expect(Object.keys(providers)).toEqual(['cc', 'magpie']);
    expect(providers.cc!.models.map(model => model.id)).toEqual(['m']);
    expect(providers.magpie!.models.map(model => model.id)).toEqual(['n']);
  });

  it('selects the requested route and model', () => {
    const patch = dshRoutesPatch(
      [route('cc', [{ id: 'm' }]), route('magpie', [{ id: 'n' }])],
      { routeId: 'magpie', model: 'n' },
    );
    expect(patch).toContain('"provider":"magpie","model":"n"');
  });

  it("declares each model's own levels and skips off-only models", () => {
    const providers = evaluatePatch(dshRoutesPatch(
      [route('magpie', [{ id: 'm', efforts: { low: 'low', max: 'ultra' } }, { id: 'plain' }])],
      { routeId: 'magpie', model: 'm' },
    )).providers;
    expect(providers.magpie!.models).toEqual([
      { id: 'm', reasoningEfforts: { low: 'low', max: 'ultra' } },
      { id: 'plain' },
    ]);
  });
});

describe('DeepSeekRuntime picker view', () => {
  const gateway = route('magpie', [
    { id: 'group/best-gpt', name: 'best-gpt', efforts: { low: 'low', high: 'high', max: 'ultra' } },
    { id: 'plain' },
  ]);
  const view = describeDshCatalog(catalog([gateway], 'group/best-gpt'), undefined, false);

  it('shows every model with its levels and the highest as default', () => {
    const model = view.routes[0]!.models.find(item => item.id === 'group/best-gpt')!;
    expect(model.efforts).toEqual(['low', 'high', 'max']);
    expect(model.highest).toBe('max');
    expect(model.effortNames).toEqual({ max: 'ultra' });
    expect(view.routes[0]!.models.find(item => item.id === 'plain')!.efforts).toEqual([]);
  });

  it('falls back to the account default model when a stored choice is gone', () => {
    const stale = describeDshCatalog(
      catalog([gateway], 'group/best-gpt'),
      { routeId: 'magpie', model: 'removed', effort: 'max' },
      false,
    );
    // The stored model no longer exists, so the card shows what would really
    // run: the account default model, keeping the effort the user chose.
    expect(stale.selected).toEqual({ routeId: 'magpie', model: 'group/best-gpt', effort: 'max' });
  });

  it('drops an effort the fallback model does not offer', () => {
    const stale = describeDshCatalog(
      catalog([route('magpie', [{ id: 'plain' }])], 'plain'),
      { routeId: 'magpie', model: 'removed', effort: 'max' },
      false,
    );
    expect(stale.selected).toEqual({ routeId: 'magpie', model: 'plain' });
  });
});

describe('DeepSeekRuntime picker choice', () => {
  const gateway = route('magpie', [{ id: 'm', efforts: { low: 'low', high: 'high', max: 'ultra' } }]);
  const source = catalog([gateway], 'm');

  it('keeps the provider default when no effort was chosen', () => {
    expect(resolveDshSelection(source, { routeId: 'magpie', model: 'm' })).toEqual({
      selection: { routeId: 'magpie', model: 'm' },
    });
  });

  it('accepts an offered level', () => {
    expect(resolveDshSelection(source, { routeId: 'magpie', model: 'm', effort: 'high' })).toEqual({
      selection: { routeId: 'magpie', model: 'm', effort: 'high' },
    });
  });

  it('replaces an unoffered level with the highest one and says so', () => {
    expect(resolveDshSelection(source, { routeId: 'magpie', model: 'm', effort: 'medium' })).toEqual({
      selection: { routeId: 'magpie', model: 'm', effort: 'max' },
      adjustedEffort: { requested: 'medium', applied: 'max' },
    });
  });

  it('rejects an unknown account or model', () => {
    expect(() => resolveDshSelection(source, { routeId: 'other', model: 'm' })).toThrow(/账号/);
    expect(() => resolveDshSelection(source, { routeId: 'magpie', model: 'other' })).toThrow(/模型/);
  });
});
