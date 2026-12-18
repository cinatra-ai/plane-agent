# Plane

The Plane agent sets up a project in your connected Plane project from a Cinatra project template and reports the project's work items back. The project manager agent runs the project from that report.

Every work item is shown to a person before it is created: the run stops on a publish card that shows exactly what goes to Plane, and nothing is written until the person chooses **Publish**. A set-up asks for one release per work item. Declining a card ends the run.

Once a release of this package is published, install it from the Cinatra marketplace by searching for "Plane" and clicking **Add**. It needs the Plane connector, connected to the Plane project the work items go to, and the Cinatra project template item type.

## Works with

- The Plane connector, which creates and lists the work items of the configured Plane project
- Cinatra project template items, which hold the tasks of a project
- The project manager agent, which runs the project once it is set up

## Capabilities

- Set up a project from a project template item and an anchor date: one work item per task, with its start and due dates counted from the anchor date, the tasks it waits for, and the Plane members you name for the template's roles (`role=<member ID>`, one per line)
- Set up a project again without creating a work item twice: each item is keyed `<project reference>/<task ID>`, and an existing item is left unchanged
- Continue an interrupted set-up: the work items already in Plane decide which task comes next
- Report the outcome (`set_up`, `refused` or `failed`), the project's work items with their keys, dates, assignees and dependencies, and a one-line summary
