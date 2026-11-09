.PHONY: start test test-unit test-integration doctor seed tick clean

# One-command start (same launcher start.bat uses: budget-aware heap cap).
start:
	node scripts/start.mjs

test:
	node --test --test-concurrency=1 "tests/**/*.test.ts"

test-unit:
	node --test --test-concurrency=1 "tests/unit/**/*.test.ts"

test-integration:
	node --test --test-concurrency=1 "tests/integration/**/*.test.ts"

doctor:
	node src/main.ts doctor

# make seed IDEA="a tool that turns invoices into reminders"
seed:
	node src/main.ts seed "$(IDEA)"

tick:
	node src/main.ts tick

# Local state only. Never touches credentials you pasted into .env.
clean:
	rm -rf data workspace logs
