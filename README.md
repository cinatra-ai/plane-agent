# Plane

The Plane agent works on a project in your connected Plane project, one request per run: it sets a project up from a Cinatra project template and reports the project's work items back, reports the work items of a project as Plane holds them now, identifies the connected workspace and project, adds a comment to one work item, moves the dates of one work item, or closes one work item. The project manager agent sets the project up once, reads the work items each time it follows the project, and starts the Plane agent for each comment, each change of dates and each close.

Every write is shown to a person first: the run stops on a publish card that shows exactly what goes to Plane, and nothing is written until the person chooses **Publish**. Declining a card ends the run. A read writes nothing and shows no card.

Once a release of this package is published, install it from the Cinatra marketplace by searching for "Plane" and clicking **Add**. It needs the Plane connector in a version that offers the status and work item update tools, connected to the Plane project the work items go to, and the Cinatra project template item type.

## Works with

- The Plane connector, which creates, lists, updates, comments on and closes the work items of the configured Plane project
- Cinatra project template items, which hold the tasks of a project
- The project manager agent, which runs the project once it is set up

## Capabilities

- Take one request per run, named by `request`: `set_up` (the default), `read`, `workspace`, `comment`, `reschedule` or `close`; every request names the project reference, and any other request is refused without a write
- Set up a project from a project template item and an anchor date: one work item per task, with its start and due dates counted from the anchor date, the tasks it waits for, and the Plane members you name for the template's roles (`role=<member ID>`, one per line)
- Set up a project again without creating a work item twice: each item is keyed `<project reference>/<task ID>`, and an existing item is left unchanged
- Continue an interrupted set-up: the work items already in Plane decide which task comes next
- Report the outcome of a set-up (`set_up`, `refused` or `failed`), the project's work items with their keys, dates, assignees and dependencies, and a one-line summary
- Read a project: with the request `read` and the project reference, report the work items of that project as Plane holds them now (outcome `read`, `refused` or `failed`), without creating or changing anything and without a publish card
- Use `workspace` with the project reference to check where the Plane connector points. It returns `<workspaceSlug>/<projectId>` in `workspace` for the project manager to record and compare. If the connector is unreachable or either value is missing or blank, the outcome is `failed` and `workspace` is empty. This request writes nothing and shows no card.
- Add a plain-text comment, exactly as released, to the work item with the key you name (`item_key`); the outcome is `commented`, `refused` or `failed`: `commented` only when the tool answers this key and the added comment with its id; any other answer of the write is `failed`, with the note that its result is unknown and must be looked at in Plane
- Close the work item with the key you name as `done` or `cancelled`; only its status changes, and the outcome is `closed`, `refused` or `failed`: `closed` only when the tool answers the item with this key and that status; any other answer of the write is `failed`, with the same note
- Move the dates of the work item with the key you name: give `start_date`, `due_date` or both (YYYY-MM-DD). Before the card the agent reads the work item's present dates; the publish card shows the key and the new dates, and each date as it is now and as it will be. Only the given dates change, and the outcome is `rescheduled`, `refused` or `failed`: `rescheduled` only when the tool answers the item with this key and the new dates; any other answer of the write is `failed`, with the note that its result is unknown and must be looked at in Plane. No date, a day that is not in the calendar, a pair that would put the due date before the start date (also against the date that stays), an item that is not found and a present date that is no calendar date are refused before the card, an item found more than once is refused there too, and a read that reports its failure ends `failed`. After the write the connector reads the item back and compares its key and both dates
- Refuse a comment, a change of dates or a close whose work item key is not of the named project, before any write
- Keep a project on one template item, one tool and one project manager: the set-up first creates the project's binding item (key `<project reference>/:binding`) naming them (`project_manager` names the project manager), and a later set-up, or a read that names the template item, is refused when the binding names another one. Of two set-ups of one project at the same time, the first create of the binding item wins. Limit: two Cinatra processes that create the same binding key at the same moment can both write it. A project set up before the binding item existed has no binding item and is refused; set it up again under a new project reference
- Report for each work item whether a person claimed it: an assignee other than the ones the set-up gave it, as the last line of the item records them

## Limits

- For the request `workspace`, a connector that reports it is not reachable ends in the outcome `failed`; an HTTP error of that read ends the run with an error and no outcome
- A write that ends in an HTTP error stops the run without a `failed` outcome or summary. If the first send used the released card, a retry writes nothing and its refusal may hide the first error. If the first send failed before using the card, a retry can write the released change once and the run then reports normally. Check Plane before trying again.
- If a step with declared outputs receives an answer that is not a JSON object, the run stops with an error. A write may already be in Plane. The create step declares no outputs, so its answer is never read.
- An HTTP error of a read also ends the run with an error
