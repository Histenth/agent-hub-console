import { createRoot } from 'react-dom/client'
import { Hub,useHub } from './hub'
import { Board } from './Board'
import { Panels } from './Panels'
import './ui.css'
function Preview(){
 const {popup,toast}=useHub()
 return <><Board/><Panels key={JSON.stringify(popup)}/>{toast&&<div role="status" className="toast">{toast}</div>}</>
}
createRoot(document.getElementById('root')!).render(<Hub><Preview/></Hub>)
