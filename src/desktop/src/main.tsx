import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'
import './glass.css'

const container = document.getElementById('root')

if (!container) {
  throw new Error('AgentHub 桌面工作台根节点 #root 不存在。')
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
