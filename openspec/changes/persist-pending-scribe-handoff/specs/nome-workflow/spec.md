## ADDED Requirements

### Requirement: Durable pending Pi handoff approval
Nome SHALL store an unapproved Scribe plan in private user state before displaying its initial approval dialog. It SHALL retain at most one pending plan for each Pi session and target repository. Nome SHALL allow the same Pi session to discover and reopen that plan for explicit approval without regenerating it.

#### Scenario: An approval dialog is missed
- **WHEN** the initial dialog closes without explicit approval
- **THEN** the exact plan remains pending, no implementation workspace is created, and no Scribe work starts

#### Scenario: A saved plan is approved later
- **WHEN** the user reopens the pending approval from the same Pi session and confirms it
- **THEN** Nome revalidates the target and current proposal, starts the saved handoff only if the validation succeeds, and removes that pending record after durable start

#### Scenario: Two chats target the same repository
- **WHEN** two Pi sessions each save a pending handoff for one repository
- **THEN** each session has an independent pending plan and replacing, approving, or discarding either plan does not remove the other

#### Scenario: A draft is no longer needed
- **WHEN** the user discards the pending draft or proposes a replacement in the same slot
- **THEN** Nome deletes or replaces only that pending record and does not change any active workflow
