import { Palette } from 'lucide-react';
import { Icon } from './Icon';
import './UiUxGallery.css';

export function UiUxGallery() {
  return <section className="ui-ux-gallery" aria-labelledby="ui-ux-gallery-title">
    <header className="ui-ux-gallery-header">
      <div>
        <p className="eyebrow">DESIGN SYSTEM</p>
        <h1 id="ui-ux-gallery-title" tabIndex={-1}><Icon icon={Palette} /> UI/UX Gallery</h1>
      </div>
    </header>
    <div className="ui-ux-gallery-frame-wrap">
      <iframe
        className="ui-ux-gallery-frame"
        src={`${import.meta.env.BASE_URL}ui-gallery/index.html`}
        title="UI/UX Gallery"
      />
    </div>
  </section>;
}
