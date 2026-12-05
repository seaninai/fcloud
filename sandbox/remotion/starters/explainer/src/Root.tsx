import { Composition } from 'remotion';
import { RootScene } from './RootScene';

export function Root() {
  return <Composition id="Main" component={RootScene} width={1280} height={720} fps={30} durationInFrames={180} />;
}
