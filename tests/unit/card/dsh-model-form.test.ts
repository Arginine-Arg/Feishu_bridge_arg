import { describe, expect, it } from 'vitest';
import { dshModelFormCard, dshModelSavedCard, NO_EFFORT } from '../../../src/card/config-card';

function form(card: any): any {
  return card.body.elements.find((element: any) => element.tag === 'form');
}

function select(card: any, name: string): any {
  return form(card).elements.find((element: any) => element.name === name);
}

const routes = [
  {
    id: 'arg-bridge-cc-switch',
    name: 'halflong',
    source: 'cc-switch' as const,
    models: [{ id: 'gpt-6.1-sol', efforts: [], name: undefined }],
  },
  {
    id: 'arg-bridge-magpie',
    name: 'Magpie 网关',
    source: 'magpie' as const,
    models: [
      { id: 'group/best-gpt', name: 'best-gpt', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], highest: 'max' },
      { id: 'group/best-flash', name: 'best-flash', efforts: ['low', 'high', 'max'], highest: 'max' },
      { id: 'api-xinlab-ioz-cn/deepseek-flash-uncensored', efforts: [] },
    ],
  },
];

describe('DeepSeekRuntime model card', () => {
  it('lists every account and model with its own levels', () => {
    const card = dshModelFormCard({
      routes,
      selected: { routeId: 'arg-bridge-magpie', model: 'group/best-gpt', effort: 'high' },
      running: false,
    }) as any;
    const options = select(card, 'model').options as Array<{ value: string; text: { content: string } }>;
    expect(options.map(option => JSON.parse(option.value))).toEqual([
      ['arg-bridge-cc-switch', 'gpt-6.1-sol'],
      ['arg-bridge-magpie', 'group/best-gpt'],
      ['arg-bridge-magpie', 'group/best-flash'],
      ['arg-bridge-magpie', 'api-xinlab-ioz-cn/deepseek-flash-uncensored'],
    ]);
    expect(options[1]!.text.content).toContain('effort low/medium/high/xhigh/max');
    expect(options[3]!.text.content).toContain('无 effort');
    expect(select(card, 'model').initial_option).toBe(JSON.stringify(['arg-bridge-magpie', 'group/best-gpt']));
  });

  it('preselects the highest level the chosen model offers', () => {
    const card = dshModelFormCard({
      routes,
      selected: { routeId: 'arg-bridge-magpie', model: 'group/best-flash' },
      running: true,
    }) as any;
    const efforts = select(card, 'reasoning_effort');
    expect(efforts.initial_option).toBe('max');
    expect((efforts.options as Array<{ value: string }>).map(option => option.value))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    const markdown = card.body.elements.find((element: any) => element.tag === 'markdown');
    expect(markdown.content).toContain('下一个模型步');
  });

  it('offers no level when the chosen account exposes none', () => {
    const card = dshModelFormCard({
      routes: [routes[0]!],
      selected: { routeId: 'arg-bridge-cc-switch', model: 'gpt-6.1-sol' },
      running: false,
    }) as any;
    const efforts = select(card, 'reasoning_effort');
    expect(efforts.initial_option).toBe(NO_EFFORT);
    expect(efforts.options).toEqual([
      { text: { tag: 'plain_text', content: '该账号的模型不提供 reasoning effort' }, value: NO_EFFORT },
    ]);
  });

  it('keeps a saved effort the chosen model offers', () => {
    const card = dshModelFormCard({
      routes,
      selected: { routeId: 'arg-bridge-magpie', model: 'group/best-gpt', effort: 'medium' },
      running: false,
    }) as any;
    expect(select(card, 'reasoning_effort').initial_option).toBe('medium');
  });

  it('reports a replaced effort and where the change applies', () => {
    const card = dshModelSavedCard({
      routeName: 'Magpie 网关',
      model: 'group/best-flash',
      effort: 'max',
      applied: 'running',
      adjustedEffort: { requested: 'xhigh', applied: 'max' },
    }) as any;
    const markdown = card.body.elements.find((element: any) => element.tag === 'markdown');
    expect(markdown.content).toContain('不提供 `xhigh`');
    expect(markdown.content).toContain('最高等级 `max`');
    expect(markdown.content).toContain('下一个模型步');
  });
});
