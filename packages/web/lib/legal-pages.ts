export interface LegalSection {
  readonly id: string
  readonly heading: string
  readonly paragraphs?: readonly string[]
  readonly bullets?: readonly string[]
}

export interface LegalDocument {
  readonly slug: "terms" | "privacy"
  readonly eyebrow: string
  readonly title: string
  readonly description: string
  readonly effectiveDate: string
  readonly entity: string
  readonly intro: string
  readonly sections: readonly LegalSection[]
}

export const LEGAL_CONTACT_EMAIL = "hello@sisyphuslabs.ai"

export const TERMS_DOCUMENT: LegalDocument = {
  slug: "terms",
  eyebrow: "Legal",
  title: "Terms of Service",
  description:
    "Terms of Service for omo.dev, OmO CLI, OmO Desktop, OmO accounts, and Early Access services by Sisyphus Labs, Inc.",
  effectiveDate: "December 6, 2026",
  entity: "Sisyphus Labs, Inc.",
  intro:
    'These Terms of Service ("Terms") govern your access to and use of omo.dev, the OmO CLI, OmO Desktop, OmO accounts, and Early Access services (including Dori) provided by Sisyphus Labs, Inc. ("Sisyphus Labs", "we", "us"). By accessing or using the Services, you agree to these Terms.',
  sections: [
    {
      id: "eligibility-and-accounts",
      heading: "1. Eligibility and Accounts",
      paragraphs: [
        "You must be at least 18 years old to create an OmO account or use Early Access services. If you use the Services on behalf of an organization, you represent that you have authority to bind that organization to these Terms.",
        "You are responsible for safeguarding your sign-in credentials, connected devices, and API keys, and for all activity that occurs under your account. Notify us promptly if you suspect unauthorized access.",
      ],
    },
    {
      id: "early-access",
      heading: "2. Early Access and Service Changes",
      paragraphs: [
        "Certain features and products, including OmO accounts, cloud sync, and Dori Early Access, are offered on an early-access basis. Early Access features may change rapidly, contain bugs, be subject to usage limits, or be modified or discontinued at any time.",
        "Access to Early Access programs does not guarantee continued availability, pricing, or specific functionality.",
      ],
    },
    {
      id: "your-content",
      heading: "3. Your Content and Local Execution",
      paragraphs: [
        "You retain all ownership rights in your code, prompts, files, and other content. OmO CLI and OmO Desktop are designed to run primarily on your own machine.",
        "AI-generated code, commands, and actions can be inaccurate or unintended. You are solely responsible for reviewing outputs, commands, and actions before executing or relying on them in any environment.",
      ],
    },
    {
      id: "license-and-acceptable-use",
      heading: "4. License and Acceptable Use",
      paragraphs: [
        "Source code in our public repositories is governed by the repository license file. Subject to these Terms, we grant you a limited, non-exclusive, revocable license to use our hosted websites, accounts, and packaged applications.",
      ],
      bullets: [
        "Do not use the Services to violate applicable law or infringe the rights of others.",
        "Do not probe, disrupt, bypass rate limits or security controls, or attempt unauthorized access to any system or account.",
        "Do not use automated abuse, spam, or harmful workloads through Early Access features.",
      ],
    },
    {
      id: "third-party-services",
      heading: "5. Third-Party Model Providers and Services",
      paragraphs: [
        "The Services interoperate with third-party AI model providers, authentication providers, and external tools that you choose to connect. Your use of those third-party services is governed by their own terms and policies, and we are not responsible for their availability, outputs, or practices.",
      ],
    },
    {
      id: "feedback",
      heading: "6. Feedback",
      paragraphs: [
        "If you submit bug reports, suggestions, or other feedback, you grant Sisyphus Labs a worldwide, perpetual, royalty-free right to use that feedback to operate and improve the Services without obligation to you.",
      ],
    },
    {
      id: "disclaimers",
      heading: "7. Disclaimers",
      paragraphs: [
        'THE SERVICES ARE PROVIDED "AS IS" AND "AS AVAILABLE" WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, AND NON-INFRINGEMENT. WE DO NOT WARRANT THAT THE SERVICES WILL BE UNINTERRUPTED, ERROR-FREE, OR SECURE.',
      ],
    },
    {
      id: "limitation-of-liability",
      heading: "8. Limitation of Liability",
      paragraphs: [
        "TO THE MAXIMUM EXTENT PERMITTED BY LAW, SISYPHUS LABS AND ITS AFFILIATES WILL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES, OR FOR ANY LOSS OF DATA, PROFITS, REVENUE, OR BUSINESS INTERRUPTION ARISING OUT OF OR RELATED TO YOUR USE OF THE SERVICES.",
        "TO THE MAXIMUM EXTENT PERMITTED BY LAW, OUR TOTAL AGGREGATE LIABILITY ARISING OUT OF OR RELATING TO THESE TERMS OR THE SERVICES WILL NOT EXCEED THE GREATER OF ONE HUNDRED U.S. DOLLARS ($100) OR THE AMOUNT YOU PAID US FOR THE SERVICES IN THE TWELVE MONTHS BEFORE THE CLAIM AROSE.",
      ],
    },
    {
      id: "termination-and-law",
      heading: "9. Termination and Governing Law",
      paragraphs: [
        "You may stop using the Services at any time. We may suspend or terminate your access if you violate these Terms or if necessary to protect the Services or other users.",
        "These Terms are governed by the laws of the State of Delaware, United States, without regard to conflict-of-law principles.",
      ],
    },
    {
      id: "changes-and-contact",
      heading: "10. Changes and Contact",
      paragraphs: [
        `We may update these Terms from time to time by posting a revised version at omo.dev/terms with an updated effective date. Continued use of the Services after changes take effect constitutes acceptance. Questions about these Terms can be sent to ${LEGAL_CONTACT_EMAIL}.`,
      ],
    },
  ],
}

export const PRIVACY_DOCUMENT: LegalDocument = {
  slug: "privacy",
  eyebrow: "Legal",
  title: "Privacy Policy",
  description:
    "Privacy Policy for omo.dev, OmO CLI, OmO Desktop, OmO accounts, and Early Access services by Sisyphus Labs, Inc.",
  effectiveDate: "December 6, 2026",
  entity: "Sisyphus Labs, Inc.",
  intro:
    'This Privacy Policy explains how Sisyphus Labs, Inc. ("Sisyphus Labs", "we", "us") collects, uses, and protects information when you visit omo.dev or use the OmO CLI, OmO Desktop, OmO accounts, and Early Access services (including Dori). We do not sell your personal information and we do not train AI models on your content.',
  sections: [
    {
      id: "information-we-collect",
      heading: "1. Information We Collect",
      bullets: [
        "Account information: when you sign in to an OmO account or Early Access service, we collect your email address, display name, authentication provider identifier, device identifiers, and plan status.",
        "Service and diagnostic logs: basic operational records such as error events, authentication checks, and support or bug reports you choose to submit. We do not log secrets, API keys, or message contents.",
        "Optional usage telemetry: our CLI and desktop apps send pseudonymous product usage metrics (such as app version, OS, and feature counts) with no source code, prompts, or file paths. You can disable telemetry at any time by setting DO_NOT_TRACK=1 or OMO_DISABLE_TELEMETRY=1.",
      ],
    },
    {
      id: "local-data",
      heading: "2. Local-First Execution and Your Content",
      paragraphs: [
        "Your source code, prompts, and workspace files remain on your machine during normal local use. When you connect an external AI model provider, requests go to that provider under its own privacy policy.",
        "Where Early Access services sync or store conversation records on our infrastructure, we limit access strictly to delivering the requested service and use client-side sealing where supported.",
      ],
    },
    {
      id: "how-we-use-information",
      heading: "3. How We Use Information",
      bullets: [
        "Authenticate your account, manage connected devices, and deliver Early Access features.",
        "Maintain reliability, troubleshoot crashes, and prevent abuse or unauthorized access.",
        "Understand high-level product usage to improve OmO and respond to support requests.",
      ],
    },
    {
      id: "sharing-and-providers",
      heading: "4. Service Providers and Sharing",
      paragraphs: [
        "We share information only with trusted infrastructure, authentication, and analytics providers (such as cloud hosting, sign-in, and telemetry processors) acting on our behalf to operate the Services, or when required by law to protect our rights, users, or systems.",
        "We never sell your personal information and do not embed third-party advertising trackers.",
      ],
    },
    {
      id: "cookies-and-storage",
      heading: "5. Cookies and Browser Storage",
      paragraphs: [
        "We use essential cookies and local browser storage to keep you signed in and remember site preferences such as theme and language. We do not use third-party ad tracking cookies.",
      ],
    },
    {
      id: "retention-and-deletion",
      heading: "6. Retention and Deletion",
      paragraphs: [
        `We retain account and operational information only for as long as needed to provide the Services, meet legal obligations, or resolve disputes. You may request access to or deletion of your account data at any time by emailing ${LEGAL_CONTACT_EMAIL}.`,
      ],
    },
    {
      id: "security",
      heading: "7. Security",
      paragraphs: [
        "We use industry-standard technical and organizational measures, including TLS encryption in transit, least-privilege access controls, and strict telemetry field filtering, to protect information. No method of transmission or storage is completely secure.",
      ],
    },
    {
      id: "children",
      heading: "8. Children",
      paragraphs: [
        "The Services are not directed to children under 13, and we do not knowingly collect personal information from children under 13.",
      ],
    },
    {
      id: "changes-and-contact",
      heading: "9. Changes and Contact",
      paragraphs: [
        `We may update this Privacy Policy from time to time by posting the revised version at omo.dev/privacy with an updated effective date. Questions or privacy requests can be sent to ${LEGAL_CONTACT_EMAIL}.`,
      ],
    },
  ],
}
