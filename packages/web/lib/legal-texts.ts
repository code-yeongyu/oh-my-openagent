// The final English texts of omo.dev/terms and omo.dev/privacy, copied verbatim from the source documents.
// Edit them only by replacing a whole text with a newer final version.

export const TERMS_MARKDOWN = `# Terms of Service

**Sisyphus Labs, Inc. · Effective December 12, 2026**

These Terms of Service (the "Terms") are an agreement between you and Sisyphus Labs, Inc. ("Sisyphus Labs", "we", "us"). Sisyphus Labs is the party that offers the Services described below.

These Terms replace every earlier version of the terms for omo.dev and the OmO software, including the older terms in the source repository that spoke for an individual maintainer.

## 1. The Services and your acceptance

1.1 The "Services" are:

- the omo.dev website and documentation;
- OmO accounts and the account pages (\`app.omo.dev\`);
- sign-in and device sign-in (\`signin.omo.dev\`);
- the OmO CLI (OmO Native) and OmO Desktop, including installers and updates (\`get.omo.dev\`);
- memory sync;
- the relay and remote sessions between your own computers;
- Early Access hosted features: hosted sessions, Dori and model credits;
- beta access, whether it came from an invitation, the waitlist or the public beta;
- feedback and problem reports;
- usage telemetry, including the telemetry of the OpenCode plugin and the Codex adapter.

1.2 You accept these Terms when you continue past the sign-in page, which says "By continuing you agree to the Terms and Privacy policy", and when you create an account, approve a device or otherwise use the Services. If you do not agree, do not use the Services.

1.3 If you use the Services for a company or another organisation, you accept these Terms for it and confirm that you are allowed to. "You" then means you and that organisation. Use only the accounts, computers and data you are authorised to use.

1.4 Our Privacy Policy at \`https://omo.dev/privacy\` explains how we handle personal data. Accepting these Terms is not consent to processing that needs a separate choice from you, such as usage telemetry.

## 2. Who can use the Services

2.1 You must be at least 18 years old to create an account or to use Early Access features, and you must be legally able to enter into this agreement. The age rule applies even where a parent or guardian would allow the use.

2.2 You may not use the Services if the law that applies to you forbids it.

## 3. Your account, sign-in and devices

3.1 **Sign-in methods.** You sign in with GitHub, Google, Apple or a 6-digit code sent to your email address. An OmO account has no password. Clerk, our identity provider, handles identity for us, sends the email codes and runs a bot check when you sign up. If you sign in with GitHub, Google or Apple, that provider's terms apply to your account with it.

3.2 **Your email address.** Keep the email address on your account under your control. Sign-in codes, security notices and notices under these Terms go to it.

3.3 **Device sign-in.** The OmO CLI and OmO Desktop sign in with a device code: the device shows a code and you approve it in your browser. The approval page shows the code, when it expires, the device name, its operating system, and whether it is the app, a browser or the CLI. **Never approve a code you did not ask for.** Approving a code gives that device access to your account.

3.4 **Device invites.** A CLI or Desktop device that is already signed in can invite a new computer to your account without a browser approval. An invite works once, lasts five minutes and counts against your account's device limit. Each use appears in your account history and you receive an email about the new device. You can turn device invites off for your account.

3.5 **Protecting devices and keys.** Private keys, tokens and account ids are stored on your device: in the operating system's credential store or, on Linux without one, in a file that only its owner can read. Anyone who controls your device or your sign-in method can act as you. You are responsible for:

- keeping your devices, operating-system accounts, email account, sign-in methods, passkeys, recovery keys and recovery phrases secure, with recovery material kept apart from the devices it protects;
- signing out or removing devices and browsers that you no longer use or control, which you can do from the account pages; removing a device ends its access but does not erase what that device already holds;
- activity through your account or through a device you approved, unless it results from our own breach of these Terms or of a duty the law places on us;
- telling us at \`support@omo.dev\` without delay if you believe someone else has used your account.

3.6 **Account history.** The account pages show a history of sign-ins, devices added, removed or signed out, browser sign-outs, sign-in methods added or removed, and device invites. Check it if something looks wrong.

3.7 **Passkeys.** You can add passkeys that confirm secrets sent to sessions on your other devices. They are optional. A passkey prompt does not replace reading what you approve.

3.8 **Desktop without an account.** Once installed, OmO Desktop can run without an account. That mode carries no account features. These Terms apply to it as well.

## 4. Beta and Early Access

4.1 Hosted sessions, Dori and model credits are Early Access features. Beta access covers software and features that we release before general availability, such as OmO Desktop builds.

4.2 Early Access and beta features are unfinished. They can change, have limits, contain defects, lose data, be interrupted or be withdrawn. Do not keep the only copy of anything you need in them, and do not rely on them as your only way to finish time-critical work.

4.3 We decide who has beta access, and a grant of access can carry an expiry date. While the public beta is open, an email address that the identity provider has verified receives access at sign-in. Earlier grants from an invitation or the waitlist stay in place. We may close the public beta or withdraw access.

4.4 Downloading OmO Desktop from our download pages needs sign-in and beta access. Download links are tied to your account and expire after a few minutes. Do not pass them on.

4.5 Where we reasonably can, we give notice before we withdraw a feature. An urgent security or legal reason can require us to act first.

## 5. Model credits

5.1 **Model credits.** Model credits are granted as whole credits for each UTC calendar month. One credit equals one US dollar of metered hosted model use. Hosted model calls are metered, and their metered cost counts against your credits. Credits you do not use in a month do not roll over. Credits are not money: they cannot be transferred, sold or exchanged for cash.

5.2 **Paid features.** A paid feature, when offered, is sold on the price and billing terms shown at purchase, which then form part of these Terms. A monthly credit allowance does not by itself create a price or a billing schedule; a duty to pay arises only from purchase terms you were shown and accepted.

5.3 You must not get around device, computer, storage or usage limits.

## 6. Licences

6.1 **Source code.** The OmO source code that we publish is licensed under the Sustainable Use License, version 1.0, found in the repository. In short, it allows internal business use, non-commercial use and personal use, and redistribution free of charge for non-commercial purposes. The licence text, not this summary, sets your rights in the source code. Third-party components keep their own licences.

6.2 **Contributions.** If you contribute to the repository, the contributor licence agreement in the repository applies to your contribution.

6.3 **Packaged apps and hosted services.** The installers and packaged builds of the OmO CLI and OmO Desktop that we distribute, and the hosted parts of the Services (accounts, sync, relay, hosted features and the websites), are licensed, not sold. While you comply with these Terms, we give you a limited, non-exclusive, non-transferable, revocable licence to install and run the packaged apps on computers you own or control, and to use the hosted services, for your personal use or your internal business use.

6.4 **How the licences fit together.** Where a packaged app contains code published under the repository licence or a third-party licence, that licence continues to govern that code. Nothing in these Terms takes away a right that such a licence gives you, or a right that the law does not allow you to give up. A right to use the source code does not by itself give you an account, access to our infrastructure or model credits.

6.5 **Updates.** The CLI checks for a new release at most once a day, and OmO Desktop checks its update feed. Updates are part of the Services. You can turn the CLI check off by setting \`OMO_SKIP_VERSION_CHECK\` or \`OMO_OFFLINE\`.

## 7. Acceptable use

7.1 You must not:

- use the Services to break the law or to infringe or violate anyone's rights;
- access, or try to access, an account, device, session or data that is not yours; the relay and remote sessions are for your own computers;
- trick anyone into approving a device code or releasing a secret;
- get around rate limits, quotas, the sign-up bot check, beta or download access controls, device revocation or any security feature;
- interfere with the hosted services, overload them, or probe, scan or test them for weaknesses without our permission; what you may do with the published source code is a matter for its licence;
- use the hosted services to create or spread malware, to attack or gain unauthorised access to systems, or to send spam;
- resell, rent or sublicense the hosted services, your account or your model credits, or let others use them as their own;
- use the Services where export control or sanctions law forbids it;
- send us reports or feedback that contain credentials, or personal data of other people that you have no right to send.

7.2 These rules also apply to what you instruct an agent to do. You must not use automation to do what you may not do yourself.

7.3 You must also follow the terms and usage policies of the model providers and other third-party services you use with the Services.

## 8. Your content and local execution

8.1 **Local execution.** The OmO CLI and OmO Desktop run on your own computer. Your prompts and code go from that computer directly to the model providers you configure, under those providers' terms. Running an app locally does not mean that everything you give it stays on your computer: think about the provider you chose, any remote or hosted session, what you sync and what you put in a report.

8.2 **Your content stays yours.** "Your content" is what you put into or produce with the Services: prompts, code, files, memory, session messages and the like. You keep every right you have in it. We claim no ownership of it.

8.3 **What we may do with it.** Some of your content reaches our systems: encrypted sync and relay data, hosted session messages, session aliases, published agent activity, and reports you choose to send. You give us a non-exclusive, worldwide, royalty-free licence to host, store, copy, transmit and process that content only as needed to provide, secure and support the Services for you, and to let the providers that work for us do the same for that purpose. **We do not train AI models on your content.** The licence ends when the content is gone from our systems, including backups.

8.4 **Your responsibility for content.** You are responsible for your content and for having the rights and permissions needed to use it with the Services and with the model providers you choose. That includes confidential information, personal data and other people's code.

8.5 **Your computer.** Software that runs on your computer works with the access you give it. You are responsible for that computer, for the projects and folders you open, for the tools and actions you allow, and for keeping backups.

## 9. AI output and agent actions

9.1 The Services use AI models and agents. Their output can be wrong, incomplete, insecure, out of date or unsuitable for your purpose, and it can read as confident when it is wrong. Output can also resemble material that belongs to someone else or that was produced for another user. We do not promise that it is original, exclusive or free of other people's rights.

9.2 Agents do more than answer. They can use tools, delegate tasks to other agents and, where you turn that on, use the computer they run on. Their actions can have real effects on your files, systems and accounts.

9.3 **Review before you rely.** You are responsible for reviewing AI output and agent actions before you rely on them. Read code before you run, merge or ship it. Check facts before you use them. When a session waits for your approval, read what you are approving. Use version control and keep backups. An approval prompt does not mean that every action will ask for approval, or that an approved action is safe.

9.4 Output is no substitute for advice from a qualified professional.

9.5 You decide how to use output, and you are responsible for that use.

## 10. Third-party model providers and services

10.1 **Providers you configure.** You choose the model providers that the OmO CLI and OmO Desktop use. Your agreement for those models is with the provider. The provider's terms, prices, limits and privacy practices apply to what your computer sends it. We are not a party to that agreement and are not responsible for the provider's service or for what it does with your data. If a provider restricts your account with it, features that depend on that provider stop working for you.

10.2 **Built-in models.** Hosted features use built-in models that we pay for and that third-party model providers serve. We may change which models and providers are built in.

10.3 **Other third-party services.** The Services work with services run by others: for example GitHub, Google and Apple for sign-in, and GitHub for source code, releases and update checks. Their own terms govern them. The Privacy Policy lists the providers that handle personal data for us.

10.4 We are not responsible for third-party services, and they can change or stop without notice from us. Our own duties for the Services we provide stay in place.

## 11. Memory sync

11.1 Memory sync copies your OmO memory between your approved devices. It is end-to-end encrypted: your devices encrypt and sign each batch, and our servers store ciphertext, wrapped keys and ordering metadata. Our servers never decrypt or merge your memory, and our staff cannot read it.

11.2 **Keys and recovery.** The keys are wrapped to each approved device and to your recovery keys, which are a dedicated passkey or a recovery phrase. Removing a device rotates the keys. **If you lose every approved device and every recovery key, your synced data cannot be recovered. We hold no key that opens it, so we cannot recover it for you, reset it or make an exception.** Access to your sign-in email alone does not restore it. Set up a recovery key and keep it somewhere safe.

11.3 **Turning sync off.** If you turn sync off, the server copy (batches, snapshots, the keyring and recovery wraps) is erased after 30 days unless you turn sync back on. Deleting your account erases it at once. Memory on your devices stays where it is. Per-item history is kept for 30 days.

11.4 **Not a backup.** Sync is not a backup service. Keep your own backups of anything you cannot afford to lose.

## 12. Relay and remote sessions

12.1 Your own computers can reach each other through the OmO relay: projects and threads of one computer open on another, and the work runs on the computer that owns the thread. You are responsible for what a remote session does on that computer.

12.2 Relay traffic is end-to-end encrypted. The relay sees envelopes, not session titles or names.

12.3 **Names and activity are not encrypted end to end.** A name you give a session (a session alias) is stored in plain text. So is the short detail that a device may publish with agent activity. Do not put secrets in them.

## 13. Hosted features

13.1 Hosted features are Early Access features (section 4). They run on OmO infrastructure, not on your computer.

13.2 **Hosted sessions.** A hosted session keeps its messages (yours, the assistant's, tool results and summaries) in the hosted session's store. The end-to-end encryption of sync and the relay does not cover them. Use hosted sessions only for work that you may process and store there.

13.3 **Dori.** Dori is an always-on companion product. There is one per account.

13.4 **Hosted model calls.** Hosted model calls use built-in models that we pay for. They are metered, and the metered cost counts against your model credits (section 5.1).

13.5 We may set limits on hosted features and change them. We do not promise that a hosted feature is available at any given time.

13.6 Deleting your account erases your hosted data (section 17).

## 14. Telemetry and reports

14.1 The Privacy Policy states exactly what usage telemetry contains, what it never contains, where it goes, how long it is kept and how to turn it off. In summary:

- The OmO CLI asks once and sends nothing until you answer yes. OmO Desktop asks and sends nothing before you allow it. The two answers are separate.
- The OpenCode plugin and the Codex adapter do not ask. Each sends one activity event a day unless telemetry is turned off.
- \`omo telemetry off\` turns telemetry off in every product. Turning it off changes nothing else in the Services.

14.2 A feedback or problem report is sent only when you choose to send it, after a preview of exactly what will be sent. A report can include recent conversation messages, the working directory, settings and logs, which usage telemetry never contains. Read the preview before you send, and remove anything you have no right to disclose. Our filter cannot catch every secret in free text.

14.3 Automatic crash reporting is switched off in the CLI and in OmO Desktop.

## 15. Feedback

15.1 "Feedback" means ideas, suggestions and comments about the Services that you give us, in a report or anywhere else.

15.2 You give us a perpetual, irrevocable, worldwide, royalty-free licence, which we may sublicense, to use feedback for any purpose, without payment or credit to you.

15.3 Conversation messages, logs and other content attached to a report are not feedback. They remain your content under section 8. We use them only to look into the problem you reported, and never to train AI models.

## 16. Intellectual property

16.1 We and our licensors own the Services, including the hosted services, the websites, the documentation, and the names and logos of Sisyphus Labs, OmO and Dori.

16.2 The only rights you get are the licences in section 6. You may say which of our products you use. You may not use our names or logos in a way that suggests we sponsor or endorse you.

16.3 If you believe that something in the Services infringes your copyright, write to \`hello@sisyphuslabs.ai\` with enough detail for us to find it.

## 17. Suspension, termination and account deletion

17.1 **Stopping.** You can stop using the Services at any time. Signing out or uninstalling an app does not delete your account.

17.2 **Export.** You can export your data from the "Your data" page of your account. The export is one archive, \`omo-export.tar\`. Credentials are never exported.

17.3 **Deleting your account.** You can delete your account from the same page. We ask you to sign in again first and then to type your email address to confirm. Deletion at once revokes your devices, browser sessions and tokens. It then erases your account rows, your stored objects, the server copy of your sync data and your hosted data, and then deletes your identity at Clerk. Deletion cannot be undone. It does not remove OmO software or data from your own computers, and it does not remove usage telemetry, which is not tied to your account. The Privacy Policy says what little is kept after deletion, for how long, and how to have telemetry deleted.

17.4 **Suspension and closure by us.** We may suspend or limit your access, or close your account, if:

- you seriously or repeatedly breach these Terms;
- your use puts the Services, other people or us at risk;
- the law or an authority requires it; or
- we withdraw an Early Access or beta feature that you use.

What we do will be in proportion to the reason. Where we can, we tell you by email first, say why, and give you the chance to fix the problem and to export your data. We may act without warning where the risk is urgent or the law requires it. You can write to \`support@omo.dev\` to challenge a restriction.

17.5 **Ending the Services.** We may stop offering the Services or a part of them. If that takes away a paid feature you have bought, it is a material change under section 22.

17.6 **What continues.** Rights you hold under the repository licence do not depend on an account. Sections 8.2, 15, 16, 18, 19, 20, 21 and 23 continue to apply after these Terms end.

## 18. Disclaimers

18.1 **The Services are provided "as is" and "as available". To the extent the law allows, we give no warranty of any kind, whether express, implied or statutory, including warranties of merchantability, satisfactory quality, fitness for a particular purpose, title and non-infringement.**

18.2 We do not promise that:

- the Services will be uninterrupted, secure or free of errors;
- AI output or agent actions will be accurate, safe or fit for your purpose;
- data will never be lost;
- Early Access or beta features will keep working or will become generally available.

18.3 Some laws do not allow some of these exclusions. Where that is so, the exclusion applies only as far as the law allows. Statutory guarantees and other rights that the law gives you and that cannot be waived stay in place.

## 19. Limitation of liability

19.1 **To the extent the law allows, Sisyphus Labs and its officers, employees and contractors are not liable for indirect, incidental, special, consequential, exemplary or punitive damages, or for loss of profits, revenue, data, goodwill or business, arising out of or related to the Services or these Terms, whatever the legal ground and even if we were told the loss was possible.**

19.2 **To the extent the law allows, our total liability for all claims arising out of or related to the Services or these Terms is limited to the greater of USD 100 or the amount you paid Sisyphus Labs for the Services in the 12 months before the claim.**

19.3 In particular, and to the same extent, we are not liable for:

- encrypted data that cannot be recovered because you lost every approved device and every recovery key;
- the results of AI output or agent actions that you relied on, allowed or approved;
- model providers and other third-party services;
- access to your account by someone who obtained your device, sign-in method, keys or an approval from you.

19.4 Nothing in these Terms excludes or limits liability for fraud, wilful misconduct or gross negligence, for death or personal injury caused by negligence, or any other liability that cannot be excluded or limited under the law that applies to you. If you are a consumer, the remedies that mandatory law gives you remain available.

## 20. Indemnity for business use

20.1 If you use the Services for a trade, business or profession, you will defend Sisyphus Labs against any claim by a third party to the extent it is caused by your unlawful use of the Services, by your material breach of these Terms, or by content of yours that infringes that party's rights. You will pay the damages finally awarded, any settlement you approve, and reasonable legal costs.

20.2 We will tell you about such a claim promptly, cooperate reasonably and let you control the defence. Neither of us may settle in a way that admits fault for the other or binds the other without the other's written agreement.

20.3 This section does not cover loss caused by our own negligence, misconduct or breach of these Terms. It does not apply to you as a consumer.

## 21. Governing law and disputes

21.1 **Governing law.** The laws of the State of Delaware, United States, govern these Terms and any dispute about them or the Services, without regard to Delaware's conflict-of-laws rules. The Federal Arbitration Act governs the interpretation and enforcement of the arbitration agreement in section 21.3.

21.2 **Courts.** Any dispute that is not resolved in arbitration under section 21.3, including a claim that falls under section 21.5 and a dispute after you opt out under section 21.6, is brought only in the state and federal courts located in the State of Delaware, and you and we accept the personal jurisdiction of those courts.

21.3 **Binding individual arbitration.** Except as section 21.5 says, you and Sisyphus Labs agree that any dispute, claim or controversy arising out of or relating to these Terms or the Services will be resolved by final and binding arbitration, not in court. The American Arbitration Association (AAA) administers the arbitration under its Consumer Arbitration Rules in effect when the arbitration starts (available at \`adr.org\`). A single arbitrator decides and may award the same individual relief that a court could. A hearing takes place by video or telephone or, if it is held in person, in the county where you live or another place we both agree on. Filing, administration and arbitrator fees are paid as the AAA rules provide. Judgment on the award may be entered in any court that has jurisdiction.

21.4 **Class-action waiver.** You and we may bring claims against each other only on an individual basis, and not as a plaintiff or class member in any purported class, collective, consolidated or representative proceeding. The arbitrator may not consolidate the claims of more than one person, may not preside over any form of class or representative proceeding, and may award relief only to the individual party seeking it and only to the extent needed for that party's individual claim. YOU AND WE EACH WAIVE THE RIGHT TO A JURY TRIAL AND TO TAKE PART IN A CLASS ACTION. If this waiver is found unenforceable for a claim, that claim is severed and brought in the courts named in section 21.2, and the rest of section 21 still applies.

21.5 **Small claims.** Either you or we may instead bring an individual claim in a small claims court that has jurisdiction, as long as the claim stays in that court and is pursued only on an individual basis.

21.6 **Opting out of arbitration.** You can opt out of sections 21.3 and 21.4 by emailing \`hello@sisyphuslabs.ai\` within 30 days after you first accept these Terms. Include your name, the email address of your account, and a clear statement that you opt out of arbitration. If you opt out, disputes are brought in the courts named in section 21.2, and the rest of these Terms still applies.

21.7 **Talk to us first.** We ask you to write to \`hello@sisyphuslabs.ai\` before starting arbitration or going to court, so that we can try to settle the matter. This is a request, not a condition.

## 22. Changes to these Terms

22.1 We may change these Terms. The changed Terms are posted at \`https://omo.dev/terms\` with a new effective date.

22.2 For a material change, we notify you by email and in the Services before the change takes effect.

22.3 At your first sign-in after the effective date of changed Terms, you must accept the updated Terms before you can keep using the Services.

22.4 If you do not accept the updated Terms, you may stop using the Services and delete your account. Before you delete it, you can export your data under section 17.

## 23. General terms

23.1 **Entire agreement.** These Terms, together with the price and billing terms shown at purchase, are the entire agreement between you and us about the Services. On price and billing, the purchase terms prevail. The repository licence and the contributor licence agreement govern the source code and contributions to it.

23.2 **Severability.** If a court finds part of these Terms unenforceable, that part applies as far as the law allows and the rest stays in force.

23.3 **Assignment.** You may not transfer these Terms or your account without our written consent. We may transfer these Terms to an affiliate, or to a successor in a merger, acquisition or sale of the business that takes on our obligations under them. We will tell you if we do. Rights that mandatory law gives you are not affected.

23.4 **No waiver.** If we do not enforce a term, we have not given it up. A waiver counts only if it is in writing.

23.5 **Notices.** We send notices to the email address on your account or show them in the product. Send notices to us at \`hello@sisyphuslabs.ai\`.

23.6 **Language.** We may provide these Terms in several languages. If the versions differ, the English version applies, to the extent the law allows.

23.7 **No third-party rights.** These Terms give rights only to you and to us.

## 24. Contact

- Legal matters: \`hello@sisyphuslabs.ai\`
- Support: \`support@omo.dev\`
- Personal data: see the Privacy Policy at \`https://omo.dev/privacy\`
`

export const PRIVACY_MARKDOWN = `# Privacy Policy

**Sisyphus Labs, Inc. · Effective December 12, 2026**

This Privacy Policy explains what personal data Sisyphus Labs, Inc. ("Sisyphus Labs", "we", "us") collects when you use omo.dev, OmO accounts, the OmO CLI, OmO Desktop, the OpenCode plugin, the Codex adapter and related services (the "Services"), how we use it, and the choices you have.

## 1. Who we are

Sisyphus Labs, Inc. is responsible for the personal data described in this policy. You can reach us at \`hello@sisyphuslabs.ai\` for privacy questions and requests, and at \`support@omo.dev\` for product support.

## 2. What we collect

- **Account information:** your email address, display name and the sign-in method you choose (GitHub, Google, Apple or an email code).
- **Devices:** the name, type and platform of the computers you sign in, and when they were last active.
- **Account activity:** sign-ins, devices added or removed, and other security events.
- **Subscription and usage:** your subscription plan and records of your usage and model credits.
- **Content you send us:** messages in hosted sessions, items you keep in hosted features, encrypted data you sync or relay between your devices, feedback and problem reports you choose to send, and messages you write to us.
- **Waitlist information:** your email address and, if you provide them, your GitHub username, its public profile details and referral information.
- **Usage telemetry:** product version, operating system and basic hardware details, locale and time zone, the features, providers and models used, and counts of sessions, tokens, costs and errors, identified by a random install id. The OmO CLI and OmO Desktop send telemetry only after you agree; the OpenCode plugin and the Codex adapter send one activity event a day unless telemetry is turned off.
- **Technical data:** IP address, browser and device information, error reports and website cookies, including analytics cookies on omo.dev.

When you use the OmO CLI or OmO Desktop with model providers you configure, your prompts and code go from your computer to those providers. We receive conversation content only when you use a hosted session or send a report.

## 3. How we use it

- to provide, operate and secure the Services;
- to provide and bill your subscription;
- to send service notices and, if you joined the waitlist, waitlist mail;
- to answer reports and support requests;
- to understand how the Services are used and to improve them;
- to prevent abuse and meet legal obligations.

Where the GDPR or a similar law applies, we rely on our contract with you, your consent (for telemetry from the OmO CLI and OmO Desktop and for the waitlist), our legitimate interests in running a secure and working service, and legal obligations.

## 4. Who processes it

We use service providers that process data for us to run the Services:

- identity and sign-in;
- cloud hosting, storage, databases and email delivery;
- product and website analytics;
- error monitoring;
- code hosting and software distribution;
- AI model providers, for hosted model calls.

If you sign in with GitHub, Google or Apple, that provider takes part in the sign-in. We may also disclose data where the law requires it, or to a successor in a merger, acquisition or sale of the business. Our providers are mainly in the United States, so your data is processed there; for transfers from the European Economic Area, the United Kingdom or Switzerland we use a transfer mechanism that the law recognises.

## 5. How long we keep it

We keep account, device, subscription and hosted data until you delete your account. Synced data is erased 30 days after you turn sync off, or when you delete your account. Problem reports are kept for 90 days. Telemetry is kept for up to three years, and statistics with no install id may be kept longer. A waitlist entry is kept until you ask us to delete it. After an account is deleted, a minimal record of the deletion is kept for 90 days, and copies in backups remain until the backups expire.

## 6. Your choices and rights

- **Export your data** from the "Your data" page of your account.
- **Delete your account** from the same page. Deletion cannot be undone.
- **Manage devices and sessions** from the account pages.
- **Turn telemetry off** in the app's settings or by environment variable, as described in the docs. To have your telemetry deleted, email us your install id.
- **Delete a report** from your account, or with the delete token you received when you sent it.
- **Unsubscribe** from waitlist mail with the link in any waitlist email, and block website cookies in your browser.

Depending on where you live, laws such as the GDPR or the CCPA may give you the right to access, correct, delete or port your data, and to restrict or object to its processing. To use these rights, or for anything you cannot do yourself, contact \`hello@sisyphuslabs.ai\`. We act on a request about an account only when it comes from the signed-in account or its email address.

## 7. Children

The Services are not intended for anyone under 18. If we learn that we hold personal data of someone under 18, we delete it.

## 8. Changes to this policy

We post changes at \`https://omo.dev/privacy\` with a new effective date. For a material change, we notify account holders by email or in the Services before the change takes effect.

## 9. Contact

- Privacy and requests about your data: \`hello@sisyphuslabs.ai\`
- Support: \`support@omo.dev\`
`
