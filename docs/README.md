# Documentation map

[Start the demo](../README.md#quick-start) to explore the interface without an
account. For a real transfer you need two authorized installations on the same
deployment. A **context** is the chat that travels between them.

## Use the app

| Task | Start here |
| --- | --- |
| Install the desktop app, sign in, share the clipboard or use shortcuts | [Windows and macOS](installation.md) |
| Share from a phone, record hands-free or diagnose a pending upload | [Android](android.md) and [voice notes](voice-notes.md) |
| Find a chat from another device | [Device access](operations/device-access.md) and [origin names and colors](context-origins.md) |
| Read or append with an agent | [API and CLI](agent-api.md) and [portable skill](../skills/multi-device-context/SKILL.md) |
| Check what leaves a device and what deletion removes | [Privacy](privacy.md) and [security reporting](../SECURITY.md) |
| Compare the interface or reproduce a screenshot | [Gallery](showcase/README.md) |

## Change the project

1. Read [how a share reaches another device](architecture.md) and the
   [decision register](decisions.md) before changing an invariant.
2. Follow [local development](development.md) for a focused test, then
   [contributing](../CONTRIBUTING.md) and [agent instructions](../AGENTS.md)
   for the complete branch checks.
3. For a screen, start with [Material 3 Expressive](material.md). Follow the platform
   guide for [Android Views](material-android.md), [UIKit](material-uikit.md)
   or [desktop recovery](material-recovery.md). For packaging see the
   [mobile project](../apps/mobile/README.md).
4. Use the [maintenance matrix](maintenance.md) to update each affected
   guide, example and screenshot before review.

## Operate a deployment

| Task | Procedure |
| --- | --- |
| Provision your own service | [Self-hosting](self-hosting.md) and [Terraform](../infra/terraform/README.md) |
| Migrate rules, deploy, check readiness, monitor errors or roll back | [Deployment and recovery](operations/deployment.md) and [deployment skill](../.agents/skills/mdc-deployment/SKILL.md) |
| Move a legacy installation without losing its origin | [Device migration and ingress checks](operations/device-access.md) |
| Install a private iPad build | [Development installation](ipad-development-install.md), [reinstallation skill](../.agents/skills/mdc-ipad-reinstall/SKILL.md) and [native authentication](operations/ipad-native-auth.md) |
| Choose the iPad access model | For a writable client use [workspace activation](operations/ipad-workspace.md). The separate read-only pilot has its own [assembly](operations/ipad-pilot-assembly.md) and [operator procedure](operations/ipad-pilot-operator.md). |
| Qualify a Preview or investigate an update | [Updates](updates.md), [release history](../CHANGELOG.md) and [CI artifact retention](../scripts/ci/README.md) |
| Assess a dependency alert | [Audit and merge policy](../scripts/dependencies/README.md) and [patches](../scripts/security/README.md) |

A successful build, a deployed service, a published installer and a verified
device are separate results. Record the revision and the evidence for each
one you actually checked.
