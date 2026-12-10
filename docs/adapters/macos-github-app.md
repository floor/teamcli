# Setting Up the GitHub App on macOS (Owner Procedure)

This guide is for the organization owner on macOS. Every step uses your web browser and desktop apps — **no terminal commands are needed**.

Only you create the app, choose which repositories it can reach, and hold its private key. Seats never see the private key.

---

## 1. Register the GitHub App

1. Sign in to GitHub as an organization owner and open the organization's **Settings** page (`https://github.com/organizations/<org>/settings/apps`, or open the organization page → **Settings** → left sidebar **Developer settings** → **GitHub Apps**).
2. Click **New GitHub App**.
3. Fill in the basic details:
   - **GitHub App name:** choose a clear name (for example, `floor-team-seats`).
   - **Homepage URL:** `https://github.com/floor` (or your project's URL).
   - **Identifying and authorizing users:** leave **Callback URL** blank, and leave **Expire user authorization tokens**, **Request user authorization (OAuth) during installation**, and **Enable Device Flow** unchecked.
   - **Webhook:** **uncheck Active** (TeamCLI does not use webhooks).
4. Under **Permissions → Repository permissions**, set **only** these permissions (leave everything else — including Actions and Checks — as **No access**):
   - **Contents:** `Read and write` *(needed for builders pushing branches and operators merging pull requests)*
   - **Issues:** `Read and write` *(needed for leads managing issue status, milestones, and closing)*
   - **Metadata:** `Read-only` *(selected automatically)*
   - **Pull requests:** `Read and write` *(needed for creating, reviewing, commenting on, and merging pull requests)*
5. Leave **Organization permissions** and **Account permissions** as **No access**.
6. Under **Where can this GitHub App be installed?**, select **Only on this account**.
7. Click **Create GitHub App**.

---

## 2. Note the App ID and Store the Private Key

1. On the new app's **General** page, copy the **App ID** (a short number near the top of the page). This is the **only value** you will share with the team.
2. Scroll down to **Private keys** and click **Generate a private key**.
3. Your browser will download a `.pem` file.
4. Immediately save the contents of that `.pem` file in your **password manager** (your hands only).
5. Store the private key once in your Mac's credential store as a **single-line base64-encoded PEM** value (not a multi-line PEM) so the local TeamCLI daemon can mint 1-hour tokens:
   - Convert the `.pem` file's contents to a single-line base64 string (no line breaks; `TeamCLI` decodes base64-encoded PEMs in memory).
   - Open the **Keychain Access** app.
   - Select the **login** keychain in the left sidebar.
   - Choose **File → New Password Item…** from the menu bar *(exact menu wording can vary slightly across macOS versions — confirm during your walkthrough)*.
   - Enter the exact default service name `<entity>-github-app-key` (for example, `floor-github-app-key`, matching `github_app.keychain` default in `src/github-app/config.ts`) in **Keychain Item Name**, your macOS login name in **Account Name**, paste the **single-line base64** value into **Password**, and click **Add**.
   - *(Note: Linux key placement is out of scope for now; on Linux hosts, `github_app.secret` defaults to `GITHUB_APP_PRIVATE_KEY` in the entity's secret store and will be documented separately when Linux placement is enabled.)*
6. **Delete the downloaded plaintext `.pem` file** from your Downloads folder and empty the trash.

---

## 3. Install the App on Chosen Repositories

1. On the app's settings page, click **Install App** in the left sidebar.
2. Click **Install** next to the **floor** organization.
3. Choose **Only select repositories** (do **not** choose "All repositories").
4. Select only the repositories you want team seats to access (for example, `material`, `teamcli`).
5. Click **Install** and confirm if GitHub prompts for authentication.

---

## 4. Hand Off the App ID

Send the team lead **only the App ID** (the number from Step 2). Do **not** send the `.pem` file or private key.

When you later want to add or remove a repository, return to **Organization Settings → GitHub Apps → Configure** and update the selected repository list — changes take effect on the next token refresh.
