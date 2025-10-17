import Cookies from 'js-cookie'
import {withRouter,Route, Redirect} from "react-router-dom"

const ProtectedRoute = (props)=>{
    const jwtToken = Cookies.get("jwt_token") || localStorage.getItem("jwt_token");

    if(jwtToken === undefined){
        return <Redirect to="/login"/>
    }
    return <Route {...props}/>
}

export default withRouter(ProtectedRoute)