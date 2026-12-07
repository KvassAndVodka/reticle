# Reticle

Reticle is a local, keyboard-first app where one person supervises several coding agents working at the same time, and decides what each one is trusted to do.

## Language

**Reticle**:
The product: a supervision console for coding agents, run by the person who owns the work.
_Avoid_: Mission Control (describes it, is not its name)

**Harness**:
An agent program the user runs, such as Claude Code, Codex, agy or OpenCode.
_Avoid_: Agent, tool, CLI

**Session**:
One running conversation between the user and a Harness, about one piece of work.
_Avoid_: Agent, run, chat

**Plan**:
What a Session proposes to do, which the user approves before the Session changes any files.
_Avoid_: Todo list, proposal

**Checkpoint**:
A point where a Session waits for the user's decision before it goes on: plan approval, a permission request, or diff review.
_Avoid_: Gate, approval, prompt

**Interjection**:
Something the user starts in a running Session without being asked, such as a question or an interrupt.
_Avoid_: Interrupt (one kind of Interjection), message
