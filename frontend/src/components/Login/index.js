import { Component } from "react";
import { withRouter } from "react-router-dom";
import Cookies from "js-cookie"; // ✅ for JWT storage
import img2 from "./images/img2.png";
import img1 from "./images/img1.png";
import img3 from "./images/img3.png";
import "./index.css";

class Login extends Component {
  state = {
    email: "",
    password: "",
    showError: false,
    error: "",
    loading: false,
  };

  _isMounted = false; // ✅ track mount status

  componentDidMount() {
    this._isMounted = true;
  }

  componentWillUnmount() {
    this._isMounted = false;
  }

  onChangeEmail = (event) => {
    if (this._isMounted) {
      this.setState({ email: event.target.value, showError: false });
    }
  };

  onChangePassword = (event) => {
    if (this._isMounted) {
      this.setState({ password: event.target.value, showError: false });
    }
  };

  onClickRegister = () => {
    const { history } = this.props;
    if (history && typeof history.replace === "function") {
      history.replace("/signup");
    } else {
      // fallback if history isn't provided (e.g. not using react-router)
      window.location.href = "/signup";
    }
  };

  onLoginSuccess = (jwtToken) => {
    const{history} = this.props
  if (jwtToken) {
    Cookies.set("jwt_token", jwtToken, { expires: 30 });
    localStorage.setItem("jwt_token", jwtToken);

  }
  console.log("Redirecting to avatars...");
  console.log("history prop:", this.props.history);

  setTimeout(() => {
  history.replace("/avatars");
}, 50); // 50ms delay to let cookie be visible

};


  onLoginFailure = (error) => {
    if (this._isMounted) {
      this.setState({
        showError: true,
        error,
      });
    }
  };

  submitLoginForm = async (event) => {
    event.preventDefault();
    const { email, password } = this.state;

    if (this._isMounted) this.setState({ loading: true });

    try {
      const response = await fetch("http://localhost:5000/api/auth/login", {
        method: "POST",
        credentials: "include", // ✅ include cookies
        headers: { "Content-Type": "application/json", 'Accept': 'application/json' },
        body: JSON.stringify({ email, password }),
      });

      const data = await response.json();

      if (response.ok) {
        // server now returns jwt_token (also sets httpOnly cookie). Use jwt_token if returned.
        this.onLoginSuccess(data.jwt_token);
      } else {
        this.onLoginFailure(data.error_msg || "Login failed. Try again.");
      }
    } catch (err) {
      console.error("Login error:", err);
      this.onLoginFailure("Something went wrong. Please try again.");
    } finally {
      if (this._isMounted) this.setState({ loading: false }); // ✅ safe setState
    }
  };

  render() {
    const { email, password, showError, error, loading } = this.state;

    return (
      <div className="login-container">
        <div className="login-card">
          <div className="login-avatar-container">
            <img className="login-img" src={img2} alt="avatar" />
            <img className="login-img" src={img1} alt="avatar" />
            <img className="login-img" src={img3} alt="avatar" />
          </div>

          <form onSubmit={this.submitLoginForm} className="login-form">
            <label htmlFor="email">Email</label>
            <input
              type="email"
              placeholder="Enter your email"
              id="email"
              name="email"
              autoComplete="email"
              value={email}
              required
              onChange={this.onChangeEmail}
            />


            <label htmlFor="pass">Password</label>
            <input
              type="password"
              placeholder="Enter your password"
              id="pass"
              name="password"
              value={password}
              autoComplete="current-password"
              required
              onChange={this.onChangePassword}
            />

            <button className="login-button" type="submit" disabled={loading}>
              {loading ? "Logging in..." : "Login"}
            </button>

            <p className="signup-link" onClick={this.onClickRegister}>
              Don't have an account? Register
            </p>

            {showError && <p className="error-msg">{error}</p>}
          </form>
        </div>
      </div>
    );
  }
}

export default withRouter(Login);