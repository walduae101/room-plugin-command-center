---
name: workspace-hygiene
description: "Use after tests, builds and heavy 3D or media work to remove the temporary files this task made, and before heavy work to check disk space. Skip conversation and work that leaves no files."
---

# Workspace hygiene

Clean only what this task made, in this project. This is not permission to clean the disk or other projects.

## Before heavy work

- Note which files exist. Give the task its own temporary folder so you can tell your files from the owner's.
- Reuse shared tools, models and weights of the right version.
- Check free space on every drive the work touches, including unpacked and intermediate files. Keep 30 GiB free. If that is not possible, stop that part and say how much is missing.

## Before deleting anything

1. Wait until the checks are finished and nothing uses the files.
2. Check the real path, who made the file and its Git state right before deleting. An ignored, old or oddly named file is not proof that it can go. If you are not sure, keep it.
3. Never delete the owner's files, tracked sources, databases, backups, `.env` files, keys, certificates or signing files. Do not print what they contain. Unique data needs the owner's yes.
4. Delete by exact path. Do not follow links or junctions, and do not use `git clean`.
5. Keep the last one or two good builds for each platform. A failed build never replaces a good one.

## Tools

Tell the owner before you remove or replace a tool, with the reason and the way back. Keep the old one until the new one works.

## After

Check the project and its Git state again. Say what you removed and what you kept. Give a figure for the space saved only if you measured it.
