# Household folders for apps: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | An app from a file that has the whole of Media from before the dictionary is updated, on an AI agent's request, to a version that also changes Photos: the request showed no folder at all, and Allow gave it Photos | agent-consent.spec.ts "an update shows the folders with what the installed app has…"; household-folders.spec.ts "an update is looked at with what the installed app has…" |
| Range review round 1 | A version whose folders are refused was asked about without a line on folders, and Allow sent the consent for them | agent-consent.spec.ts "an update or install the folders refuse asks nobody…" |
| Range review round 1 (own) | A request made before its lines could be read, or folders that changed between the request and the Allow: the consent covers only what the person was shown | agent-consent.spec.ts "Allow never gives folders the person was not shown" |
| Range review round 1 (own) | An app with more than 30 images and ports crowded its household folders out of the request | agent-requests.test.ts "an app with very many images and ports…" |
| Range review round 1 | A space deleted from the box left who could see its folders in Drive's settings: the box took that for a damaged record and served every shared folder of an unknown kind to nobody | shared-folders.spec.ts "a deleted space takes who could see its folders along…" |
| Range review round 1 (own) | An install that was undone took its new folder out of the record, and left what an admin had set for it meanwhile in Drive's settings, with the same end | household-folders.spec.ts "an install or update that fails takes its folders out of the record again…" |
| Own review of the round-1 fixes | An agent's install request said nothing of a shared folder of no known kind, and Allow gave it | agent-consent.spec.ts "a shared folder of no kind is on the request too…" |
| Range review | The box's record of its household folders was lost while Drive kept Photos to one person; an app with Photos was installed and undone: the undo dropped that limit, and Personal was served to everyone | household-folders.spec.ts "an undone install leaves who may see a folder as it was before the install" |
| Range review | An app with a shared folder no dictionary names (`shared: {papers: …}`): the Market's install question did not name it, only an agent's request did | household-folders.spec.ts "before an install a shared folder no dictionary names…"; household-lines.spec.ts "the install dialog names…" |
