const BROWSER = {
  persistent: 'Server Browser is one Chrome on the OpenChamber host, shared by all chats. It keeps logins, cookies and site data, so never log out, clear site data or change browser settings. Tabs you open use these shared logins too, whatever the browser tool\'s own description says about a separate profile.',
  temporary: 'Server Browser gives this chat its own private Chrome on the OpenChamber host. Nothing is kept: logins and site data go when it closes.',
};

export const agentInstructions = (profile) => [
  BROWSER[profile] ?? BROWSER.persistent,
  'For a sign-in, a captcha or a file upload, ask the person to take over in the Server Browser panel and wait until they hand it back: use the server-browser/handback wait if your tools offer it, otherwise ask them to say when they are done.',
  profile === 'temporary' ? null : 'A tab unused for a day is reopened from its address, so unsaved input may be gone; take fresh tab ids from browser.snapshot.',
  'If a page needs a site permission, ask the person to set it with the site button in the panel\'s address bar.',
  'Downloads are listed in the action result and in the panel, where the person can save them into the project.',
  'Private network addresses are blocked unless the extension\'s config.json allows them. Opening one fails with an error starting "blocked:" that names the allowedOrigins entry to add; ask the person to add it.',
].filter(Boolean).join('\n');
