# Plane

Use Plane directly or through Project Manager. Give a project reference and one request per run. Unknown requests are refused. Each write needs **Publish** on a card showing the exact change. Declining ends the run. Reads need no card and write nothing. Once a release is published, add Plane from the Cinatra marketplace.

## Works with

- The Plane connector with status and work item update tools, connected to your project
- Cinatra project template items
- Project Manager, which can run a project once it is set up

## Capabilities

- `set_up` (default) creates one item per template task with dependencies and dates relative to your anchor date. Assign roles with `role=<member ID>` per line. Reruns skip existing `<project reference>/<task ID>` keys.
- Setup binds the template, tool and `project_manager` at `<project reference>/:binding`. Later setups and reads naming a template refuse conflicts. The first binding wins, but two Cinatra processes that create the same binding key at the same moment can both write it. Older projects without a binding are refused. Repeat setup under a new reference.
- Setup and `read` report keys, dates, dependencies and assignees. An assignee outside the original set counts as a claim.
- `workspace` returns `<workspaceSlug>/<projectId>`. Reported unreachability or a blank or missing part returns `failed` and an empty value.
- Give an `item_key` of this project; a key of another project is refused before any write. `comment` posts exact plain text. `close` changes only status to `done` or `cancelled`.
- `reschedule` shows old and new dates. Supply `start_date`, `due_date` or both (YYYY-MM-DD). Only supplied dates change. Before approval it refuses missing or duplicate items, no input dates, invalid current or new dates and a due date before the start, including unchanged dates. A reported read failure returns `failed`.
- Check Plane if the reply fails to confirm the key and comment with ID, status or both dates. The result is unknown (`failed`).
- Read or write HTTP errors stop the run without an outcome or summary. Check Plane before retrying. A retry after card use writes nothing and its refusal may hide the error. If unused, a retry can write once and report normally.
- Steps declaring outputs stop with an error unless the reply is a JSON object. A write may already be in Plane. Create declares no outputs and ignores its reply.
