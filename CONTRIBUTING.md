# Contributing to Multi Device Context

Start with the [local demo](README.md#quick-start) and [documentation map](docs/README.md).
Use a branch from the current target. Keep your change separate from existing
local work. For a security concern follow [private reporting](SECURITY.md).

## Make a change

1. Reproduce the problem with fictional data. Describe the starting grant,
   affected platforms, steps and expected result. The [pinned chat exercise](docs/development.md)
   shows how to follow a behavior from the fixture to its test.
2. Check the [decision register](docs/decisions.md) and follow the data through
   the [architecture](docs/architecture.md). For UI work read the [Material
   guide](docs/material.md) before editing. Add a regression test that fails
   for the original problem. Preserve pending work and test denied access.
3. The lead contributor or agent owns the documentation in the same PR.
   Apply **every** matching row of the [change matrix](docs/maintenance.md#change-matrix)
   and refresh examples and [screenshots](docs/showcase/README.md) as needed.
   Repeat the assessment after review fixes and target branch changes.

## Send for review

Follow the [branch checks](AGENTS.md#before-pushing). Use the
[PR template](.github/pull_request_template.md) and include one specific
entry per area under **Documentation impact**. Explain what you updated or
why the existing description still holds. A bare “no impact” is insufficient.
[Check the actual description locally](docs/maintenance.md#run-locally).

Report the tested commit, commands, results and any device or provider gaps.
Review the rendered guides, local links and images on a narrow screen as
well as desktop. Check for private values before pushing. Use
[the CI procedure](AGENTS.md#after-pushing) to verify the latest head and
description. Resolve review threads and failed checks before merging.

## What merging does

[Quality](.github/workflows/quality.yml) and [iPad checks](.github/workflows/ipad.yml)
run on pushes to main. [Android](.github/workflows/android.yml) and
[Native installers](.github/workflows/native-installers.yml) use path filters.
Successful main installer jobs can upload temporary Actions artifacts and
trigger [retention](scripts/ci/README.md). [Dependency updates](scripts/dependencies/README.md)
have their own merge policy. A merge alone does not deploy the hosted service,
publish a Preview release or promote the [update feed](.github/workflows/update-feed.yml).
Use the [release procedure](docs/updates.md) only for an authorized release.
