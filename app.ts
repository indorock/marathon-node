import { createApp } from './server';
const app = createApp();
const port = Number(process.env.PORT || 4000);
app.listen(port, process.env.HOST || '127.0.0.1', () => console.log('Listening on port', port));
export default app;
