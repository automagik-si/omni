import { createCloudApp } from './app';

const publicUrl = process.env.OMNI_PUBLIC_URL;
if (!publicUrl) throw new Error('OMNI_PUBLIC_URL is required');

// Bun serves the default export. This entry point deliberately starts in preview.
export default createCloudApp({ publicUrl });
