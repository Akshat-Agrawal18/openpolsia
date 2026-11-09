const csrf = document.querySelector('meta[name="csrf-token"]').content;
const target = document.getElementById('state');

async function refresh() {
  try {
    const response = await fetch('/api/state', { headers: { accept: 'application/json' } });
    const state = await response.json();
    target.textContent = JSON.stringify(
      {
        model: state.app.model,
        company: state.company,
        goal: state.goal,
        tasks: state.tasks.counts,
        approvals: state.approvals.pendingCount,
        watchdog: state.resources.watchdog,
        concurrency: state.agents.concurrency,
      },
      null,
      2,
    );
  } catch (error) {
    target.textContent = 'Dashboard could not reach the API: ' + error.message;
  }
}

void csrf;
void refresh();
setInterval(refresh, 3000);
