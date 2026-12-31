import { useUI } from './store';
import MapView from './components/MapView';
import LeftPanel from './components/LeftPanel';
import AssessmentPanel from './components/AssessmentPanel';
import SearchBar from './components/SearchBar';
import AckModal from './components/AckModal';
import PanelToggleIcon from './components/PanelToggleIcon';
import AboutPanel from './components/AboutPanel';
import ReleaseBanner from './components/ReleaseBanner';
import FirstClickHint from './components/FirstClickHint';

export default function App() {
  const toggleLeft = useUI((s) => s.toggleLeftPanel);
  const leftOpen = useUI((s) => s.leftPanelOpen);
  const toggleLabel = leftOpen ? 'Close layers panel' : 'Open layers panel';
  return (
    <>
      <AckModal />
      <div className="app">
        <header className="topbar">
          <button
            className="icon-btn panel-toggle" onClick={toggleLeft}
            aria-label={toggleLabel} aria-expanded={leftOpen} title={toggleLabel}
          >
            <PanelToggleIcon open={leftOpen} />
          </button>
          <span className="brand">OreScout</span>
          <SearchBar />
          <AboutPanel />
        </header>
        <ReleaseBanner />
        <div className="stage">
          <LeftPanel />
          <MapView />
          <AssessmentPanel />
        </div>
        <FirstClickHint />
      </div>
    </>
  );
}
