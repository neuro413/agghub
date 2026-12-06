import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles/tokens.css'
import './styles/global.css'
import './styles/components.css'
import './styles/pages/channels.css'
import './styles/pages/stats.css'
import './styles/pages/logs.css'
import './styles/pages/realtime.css'
import './styles/pages/keys.css'
import './styles/pages/users.css'
import './styles/pages/settings.css'
import './styles/pages/pool.css'
import './styles/pages/preprocess.css'
import './styles/pages/packs.css'
import './styles/pages/groups.css'
import './styles/pages/notices.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
