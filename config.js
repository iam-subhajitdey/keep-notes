// ─────────────────────────────────────────────────────────────────────────────
// Keep Clone configuration
//
// To enable Google Drive sync, replace the placeholder below with your own
// Google OAuth 2.0 *Web* Client ID. Step-by-step instructions are in README.md
// ("Enable Google Drive sync").
//
// This is a Client ID, not a secret — it is safe to publish in a static site.
// Never put a client secret or any password in this file.
// ─────────────────────────────────────────────────────────────────────────────
window.KEEP_CLONE_CONFIG = {
  // Example: "123456789012-abcdefghijklmnopqrstuvwxyz123456.apps.googleusercontent.com"
  googleClientId: "YOUR_GOOGLE_OAUTH_WEB_CLIENT_ID",

  // Name of the metadata backup file created in your Google Drive.
  // Attachment files are stored separately in Drive, named
  // "keep-clone-attachment-<id>.<ext>".
  driveFileName: "Keep Clone backup.json",

  // Automatically sync to Drive a few seconds after you edit (when signed in).
  autoSync: true,
};
