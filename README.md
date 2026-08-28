# Machine clone tool

Internal web tool to create a new machine by cloning an existing one, and at the same time:

- clone the document in the `machines` collection (change `name`, optionally set a custom doc id, optionally reset the tattoo artist list);
- link the machine to a user (add `machineRefs` to `users/{uid}`, found by `email`);
- set `organisationRef` on the machine when the machine has no studio (or when the override is ticked).

## Run

```
npm install            # if node_modules is missing
node server.js          # or: npm run serve
```

Open http://localhost:4000 and use the page.

- `serviceAccountKey.json` (the `oh-my-ink` service account) must sit in this folder.
- The server only binds `127.0.0.1`. Change the port with `PORT=5000 node server.js`.
- **Create user** section: creates the Firebase Auth account (email + password) and the `users/{uid}` document in one step, mirroring what a first sign-in to the ohmyink-admin app does (`user_type.type = 'admin'`, `credit`). You must pick an **Organisation**; that org is written to `organisationRefs` (union with any orgs auto-matched by the email / domain against each `organisation` doc's `emails` / `domains`) and the user is added to that org's `userRefs`, so the account can sign in to admin.ohmy.ink. The password is sent once over localhost to the local server and is not stored anywhere.
- Normally a `users` document only appears after the person's first sign-in to the ohmyink-admin app; the Create user section removes that dependency. You can still create the machine first and use "Link to user" afterwards.
- The fallback sign-in link shown in the UI defaults to `https://admin.ohmy.ink/signin`; override with `ADMIN_URL=http://localhost:3000 node server.js`.
- `clone.js` (the original manual clone script) is kept for reference.
