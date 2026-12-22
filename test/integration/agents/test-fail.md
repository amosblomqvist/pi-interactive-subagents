---
name: test-fail
description: Integration test agent — fails on purpose by exiting pi with a nonzero code
model: anthropic/claude-haiku-5-5
thinking: low
tools: bash
auto-exit: true
disable-model-invocation: true
---

You are a test agent. Run exactly the bash command given in your task, then stop.
