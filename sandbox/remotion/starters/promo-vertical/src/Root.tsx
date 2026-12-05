import { Composition } from 'remotion';
import { Promo } from './Promo';

export function Root() {
  return <Composition id="Main" component={Promo} width={720} height={1280} fps={30} durationInFrames={300} />;
}
