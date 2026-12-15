import { createCloudApp } from './app';

// Bun serves the default export. This entry point deliberately starts in preview.
export default createCloudApp({ publicUrl: process.env.OMNI_PUBLIC_URL ?? '' });
