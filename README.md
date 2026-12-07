# Sorvane Team Chat

A private, invite-only team chat for Sorvane. Channels: #general, #software, #admin.

- **Website:** plain HTML, CSS and JavaScript, hosted free on GitHub Pages.
- **Logins and messages:** [Supabase](https://supabase.com) (free plan). No passwords: each time someone signs in, they get a one-time code by email. Live message updates.
- **Invite only:** public sign-up is switched off. Only people you invite from Supabase can get in, and the database refuses everyone who isn't signed in.

## Setup (about 20 minutes, one time)

### 1. Create the Supabase project
1. Sign up at supabase.com and click **New project**. Pick a name (e.g. `sorvane-chat`), a strong database password and the **London** region.
2. When it's ready, open **SQL Editor > New query**, paste the whole of `supabase/schema.sql`, and click **Run**.

### 2. Turn off public sign-up
**Authentication > Sign In / Providers**: turn **off** "Allow new users to sign up". Keep the **Email** provider on.

### 2b. Make the sign-in email send a code
**Authentication > Emails > Templates > Magic Link**. Replace the message body with:

```html
<h2>Your sign-in code</h2>
<p>Enter this code to sign in to the team chat:</p>
<p style="font-size:28px;font-weight:bold;letter-spacing:4px">{{ .Token }}</p>
<p>It expires in 1 hour. If you didn't ask for it, ignore this email.</p>
```

Set the subject to `Your sign-in code` and click **Save**.

### 2c. Send emails from your own Gmail (needed)
Supabase's built-in email sender only delivers to the people who manage the Supabase project, and only a couple an hour, so team members wouldn't get their codes. Use the team Gmail instead:

1. On the Gmail account (e.g. sorvaneteam@gmail.com), turn on **2-Step Verification** at myaccount.google.com > Security.
2. Go to myaccount.google.com/apppasswords, create an app password called `Supabase`, and copy the 16-letter code.
3. In Supabase: **Authentication > Emails > SMTP Settings**, turn on **Enable custom SMTP** and fill in:
   - Sender email: the Gmail address
   - Sender name: `Sorvane`
   - Host: `smtp.gmail.com`
   - Port: `587`
   - Username: the Gmail address
   - Password: the 16-letter app password
4. Click **Save**. Then, under **Authentication > Rate Limits**, raise "emails sent per hour" to about 30.

### 3. Connect the website to Supabase
1. **Project Settings > API**: copy the **Project URL** and the **anon public** key.
2. Paste them into `config.js` in place of the placeholders and commit the change.

The anon key is designed to be public. The security rules in `schema.sql` stop anyone who isn't signed in from reading or posting.

### 4. Put the site online with GitHub Pages
1. In this repository: **Settings > Pages**. Under "Build and deployment", choose **Deploy from a branch**, branch `main`, folder `/ (root)`, then **Save**.
2. After a minute your site is at `https://<your-github-username>.github.io/<repo-name>/`.

### 5. Tell Supabase where the site lives
**Authentication > URL Configuration**:
- **Site URL:** your GitHub Pages address from step 4.
- **Redirect URLs:** add the same address.

This makes invite emails link back to your site.

### 6. Invite people
**Authentication > Users > Add user > Send invitation**, then enter their email. They get an email, click the link and type the name the team will see. From then on they sign in by entering their email and the code they're sent.

Invite yourself first the same way.

To remove someone, delete them under **Authentication > Users**.

## Good to know
- Members can delete their own messages. To remove anyone's message, delete the row in **Table Editor > messages**.
- Free Supabase projects pause after a week with no activity. Click **Restore** in the dashboard if that happens.
- Gmail allows about 500 emails a day, which is plenty for a small team.
- Sign-ins last until someone clicks **Sign out**, so people won't need a new code every time they open the page on the same device.
- Messages are stored encrypted on Supabase's servers, but this isn't end-to-end encrypted. Keep anything very sensitive off it.
- Optional: you can use your own domain, e.g. `chat.sorvanesystems.co.uk`, under **Settings > Pages > Custom domain**. Add the CNAME record it asks for in Cloudflare.

## Files
| File | What it does |
| --- | --- |
| `index.html` | Page layout: sign-in screens and chat |
| `style.css` | Look and feel |
| `app.js` | Sign-in, channels, sending, live updates |
| `config.js` | Your Supabase URL and anon key |
| `lockup.png`, `mark.png`, `favicon.png` | Sorvane logo files |
| `supabase/schema.sql` | Database tables and security rules |
