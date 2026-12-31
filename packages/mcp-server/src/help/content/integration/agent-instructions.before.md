---
title: Agent Instructions
description: System instructions for AI agents working with MCP Moira
sidebar:
  order: 3
---

This page describes system instructions automatically provided to AI agents when they connect to MCP Moira server.

## When to use a skill inside a workflow

A skill gives an agent a way to do something, such as measuring a video or rendering a report. A workflow assigns the work, keeps decisions across steps and specifies who checks the result and where a correction goes.

Suppose a course production step needs the dimensions and duration of a finished clip. Use the tool there and return the measurements to the lesson reviewer. If the whole assignment is to inspect a finished export, select Agentic Screencast Video for that inspection. A technical inspection covers only the requested properties. It gives no permission to rebuild the film or send it.

## How a larger task stays together

For a long tutorial, plan what the viewer should be able to do before writing individual passages. A reviewer might discover that the opening promises to show how to restore an order, but the demonstration starts with an order already restored. Correct the missing action and its transitions, keep the usable footage and review the complete cut again. If the product cannot restore orders, settle that premise before recording dependent scenes. A new take cannot resolve a product decision.

## How Instructions Are Delivered

MCP Moira delivers instructions through the MCP `instructions` field during server initialization.

Tool descriptions, including agent/model variants, are static catalog data. They never include the
runtime system prompt and cannot be overridden through global settings.

OAuth and API-token clients accept the current static catalog during MCP `initialize`. If an
ordinary request returns HTTP 426 with `upgrade_required`, reconnect with the same valid credential
so the client initializes again. Automatic OAuth refresh may rotate the access token and preserves
the predecessor's catalog state; catalog refresh itself does not require token rotation.

The server uses the authenticated OAuth application's name to select a supported agent profile.
A valid `X-Model-Name` can refine that profile. A persistent API token or an unrecognized app
uses the default profile. This choice affects presentation and grants no permissions.

For each instruction or reminder, the first non-null setting wins in this order — model within
the agent profile, agent, then global. An intentionally empty setting suppresses inheritance.
Cursor uses the same defaults as other clients. Workflow reminders stay stored but are ignored
by default. With `MOIRA_ENABLE_WORKFLOW_REMINDERS=true`, a nonempty workflow reminder takes
precedence over these settings for newly presented steps. A saved step
can still contain the reminder it received when first presented. Check the actual instructions
and the current step before relying on an override.

## Source of Truth

Startup migration seeds missing settings from `config/prompts/systemPrompt.md`,
`config/prompts/systemReminder.md` and any agent or model files. Administrators can customize
the settings. Migration preserves manual database edits on conflict.

The English page and portable `agent-instructions` help read the checked-in `systemPrompt.md`
directly. The Russian page shows a translation. Portable help has no language parameter or
Russian topic prefix. The server supplies the effective instructions from its database.

---

## Full System Prompt
