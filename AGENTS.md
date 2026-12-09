# Repository Guidelines

## Project Structure & Module Organization

`prototype.html` is the entry point for the Chinese-language R&D collaboration prototype. It contains the HTML shell, CSS, SVG icons, sample data, and plain JavaScript. The `db` object holds projects, workflow runs, and artifacts. The `ui` object tracks navigation and canvas interaction. Both reset on reload. Keep the prototype self-contained so contributors can open and share a single file.

## Build, Test, and Development Commands

- On Windows, run `Start-Process .\prototype.html` from the repository root to open the prototype in your default browser. The browser runs the file directly.
- For an HTTP preview, run `python -m http.server 8000 --bind 127.0.0.1` from the repository root and visit `http://127.0.0.1:8000/prototype.html`.

## Coding Style & Naming Conventions

Use two-space indentation for CSS and JavaScript. Use camelCase for JavaScript functions and properties, and kebab-case for CSS classes and `data-action` values. Keep UI labels in Chinese and save files as UTF-8. Use `esc()` for editable text interpolated into HTML. Keep Harness execution, credentials, and resource data simulated.

## Testing Guidelines

Use browser smoke tests and check the developer console for errors. For workflow changes, submit the sample load simulation, return the engineering review for rework, and approve a later round. Confirm that earlier artifacts remain accessible and independent branches retain their completed status. Check that deleting a line updates the draft while an active run uses its original workflow version. Check both desktop and narrow layouts for visual changes.

## Commit & Pull Request Guidelines

When version control is initialized, use short, imperative commit subjects such as `Add review return links`. In a pull request, summarize the behavior change and list the browser checks you ran. Link the related issue when available and include screenshots for visible changes.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`cyren2019/Cowoker`), managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles, default label names (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.
