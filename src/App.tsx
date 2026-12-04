import { Flame, ShieldCheck } from 'lucide-react';
import { MakeShortsStudio } from './components/MakeShortsStudio';

export function App() {
  return (
    <div className="studio-grid-bg min-h-screen bg-[#09090f] text-white">
      <header className="sticky top-0 z-40 border-b border-white/10 bg-[#09090f]/80 backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[#ff2a85] via-[#ff6b4a] to-[#ffb800] shadow-[0_0_24px_rgba(255,42,133,0.35)]">
              <Flame className="h-5 w-5 text-[#09090f]" />
            </div>
            <div>
              <div className="font-display text-lg font-extrabold tracking-wider text-white sm:text-xl">
                Shorts <span className="studio-gradient-text">Studio</span>
              </div>
              <div className="text-[11px] text-white/50">Local FFmpeg Clipper</div>
            </div>
          </div>
          <div className="hidden items-center gap-1.5 rounded-full border border-[#00f0ff]/25 bg-[#00f0ff]/10 px-3 py-1.5 text-xs font-medium text-[#7ff8ff] sm:flex">
            <ShieldCheck className="h-3.5 w-3.5 text-[#00f0ff]" />
            <span>Local FFmpeg · private to this computer</span>
          </div>
        </div>
      </header>
      <main>
        <MakeShortsStudio />
      </main>
    </div>
  );
}

export default App;
