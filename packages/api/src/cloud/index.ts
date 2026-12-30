import { createCloudAppFromEnv } from './startup';

export default await createCloudAppFromEnv(process.env);
