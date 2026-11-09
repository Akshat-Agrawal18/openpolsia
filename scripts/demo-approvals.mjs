import { createRuntime } from '../src/runtime.ts';
import { ScriptedProvider } from '../src/core/llm.ts';
import { runTask } from '../src/agents/runner.ts';

const runtime = createRuntime();
const company = runtime.store.active();
if (!company) {
  console.error('No active company. Run: npm run seed -- "your idea" first.');
  process.exit(1);
}
const goal = runtime.store.currentGoal(company.id);

function spendCall(args) {
  return {
    content: null,
    toolCalls: [{ id: 'call_demo', name: 'spend.request', arguments: JSON.stringify(args) }],
    usage: { inputTokens: 12, outputTokens: 6 },
    model: 'scripted',
    provider: 'mock',
  };
}

const requests = [
  {
    agent: 'engineer',
    kind: 'buy-domain',
    title: 'Register a .com domain for the launch',
    description: 'Pick a short brandable .com and point it at the product site.',
    spend: {
      kind: 'domain',
      title: 'Register sablelabs.com for one year',
      description: 'Registrar price for a .com, one year, with privacy protection.',
      costAmount: 12,
      costCurrency: 'USD',
      recurring: true,
      reason: 'A real domain makes the launch page credible and lets email work.',
      alternatives: 'Free subdomain on the local host (/sites/sable-labs), or a free Cloudflare Pages URL.',
    },
  },
  {
    agent: 'marketer',
    kind: 'boost-post',
    title: 'Promote the launch post',
    description: 'Consider a small paid boost once organic reach is measured.',
    spend: {
      kind: 'ad_spend',
      title: 'Boost the launch post for 3 days',
      description: 'Small audience test on the connected social account.',
      costAmount: 30,
      costCurrency: 'USD',
      recurring: false,
      reason: 'Organic reach is small before the first 100 followers.',
      alternatives: 'Post at no cost on LinkedIn, ask early users to share, write one more organic post.',
    },
  },
];

for (const request of requests) {
  const task = runtime.queue.enqueue({
    companyId: company.id,
    goalId: goal ? goal.id : null,
    agent: request.agent,
    kind: request.kind,
    title: request.title,
    description: request.description,
    priority: 55,
  });
  const claimed = runtime.queue.claim(60);
  const provider = new ScriptedProvider([spendCall(request.spend)]);
  const outcome = await runTask(claimed, {
    config: runtime.config,
    db: runtime.db,
    store: runtime.store,
    queue: runtime.queue,
    events: runtime.events,
    registry: runtime.registry,
    provider,
    approvals: runtime.approvals,
    guard: runtime.guard,
    signal: new AbortController().signal,
  });
  console.log(request.kind + ' -> ' + outcome.status);
}

console.log('pending approvals: ' + runtime.approvals.pendingCount());
runtime.close();
