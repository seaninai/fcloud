import { Composition } from 'remotion';
import { DataMotion } from './DataMotion';

export function Root() {
  return <Composition id="Main" component={DataMotion} width={1280} height={720} fps={30} durationInFrames={180} />;
}
